# Stand des Ports

Referenz ist der Commit `4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd` von [microsoft/playwright](https://github.com/microsoft/playwright/tree/4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd). Geprüft wurde am 26.12.2026 lokal auf Apple Silicon mit Blood 0.0.23 und Node 25.9.0. Die Playwright-Builds waren Chromium Headless Shell 161.0.8219.4 (1260), Firefox 162.0.1 (1589) und WebKit 27.2 (2413).

## Nachweise

| Prüfung | Lokales Ergebnis |
| --- | --- |
| Blood-Treiber | 60 Tests in beiden Chromium-Modi, siehe Beobachtungen zum Schnellmodus |
| Blood-Runner | 30 Tests bestanden. Zusätzlich Fehler, Wiederholung, Filter, Sharding und Browserwiederverwendung über TypeScript geprüft |
| HTTP-API | 11 native Tests bestanden |
| Client | 267 Tests bestanden, darunter Integrationstests mit allen drei Browsern |
| Identische TS-Specs für Gästeliste und Datei-Import | Je 12 Ausführungen mit dem eigenen Runner und der Originalversion bestanden |
| Microsoft-Specs, Chromium | Alle 23 zuvor offenen Fälle bestanden. In den ursprünglichen 18 Dateien bestanden damit 421 Fälle, einer wurde übersprungen |
| Inventar | 82 Klassen, 797 Methodeneinträge, 325 Protokollbefehle und 549 Spec-Dateien. 481 Methodeneinträge sind als teilweise umgesetzt erfasst. Eine vollständige Prüfung aller Optionen und Sprachvarianten steht aus |

Die [Agentenschnittstelle](AGENT-PROTOCOL.md) wurde über JSON-Zeilen mit den drei Engines und über MCP mit Chromium geprüft. Die zusätzliche Packlisten-Suite besteht in allen drei Browsern mit je sechs Tests.

### Microsoft-Tests

`./pw conformance --extended` prüft 95 vollständige Dateien aus `tests/page` und 14 aus `tests/library`. Die 2.084 Fälle pro Browser umfassen unter anderem Navigation und Verlauf, Frames, HTTP-Routen, WebSockets, Downloads, Speicherzustände, Uploads, Touch-Eingaben, ARIA-Snapshots und Assertions. Der Runner verwendet drei Worker, frische Kontexte und lokale Server mit den Testdateien der Referenzversion. Der Host stellt die benötigten Fixtures und den YAML-Vergleich für Snapshots bereit. Das Zeitlimit liegt bei 15 Sekunden pro Test. Die Dateien werden vor dem Start mit dem Referenzcommit verglichen. Die Testzahlen sagen nichts über die übrigen Playwright-Dateien aus.

| Browser | Bestanden | Übersprungen | Erwarteter Fehler | Unerwarteter Fehler |
| --- | ---: | ---: | ---: | ---: |
| Chromium | 2.069 | 12 | 3 | 0 |
| Firefox | 2.049 | 35 | 0 | 0 |
| WebKit | 2.053 | 24 | 7 | 0 |
| Gesamt | 6.171 | 71 | 10 | 0 |

Jeder Fall lief einmal. Microsoft markiert `ER-003` für WebKit als erwarteten Fehler. Die Fehlermeldung enthält die Seitenadresse statt des per `sourceURL` angegebenen Skriptnamens. Weitere erwartete Fehler betreffen Zahleneingaben in WebKit, POST-Daten und Cookie-Header. Die [Ergebnisdatei](evidence/conformance.json) listet Fallzahlen pro Datei, Ausnahmen und die 23 zuvor offenen Fälle auf.

Alle 23 Fälle bestanden in allen drei Browsern. Sie betreffen drei Fälle von `page.evaluate`, elf Konsolentests und neun Fälle von `pageerror`. Dazu gehören verschachtelte Aufrufe, der Abbruch beim Entfernen eines Frames, die Argumente von Konsolenausgaben und die Fehlerhistorie nach einer Navigation. Die [Client-Dokumentation](client/README.md) beschreibt die unterstützten Aufrufe und ihre Grenzen.

## Bekannte Einschränkungen und weitere Arbeit

1. **Ereignisse und Lebenszyklus.** Der Treiber verarbeitet Befehle nacheinander. Während `evaluate` auf ein Promise wartet, können weitere Befehle ausgeführt werden. Popups mit Öffner und einzelne Frames anderer Herkunft sind unterstützt. Weitere Arbeit erfordern Downloads in persistenten Profilen, Worker, Browserabstürze, Wiederverbindung und die Reihenfolge der Ereignisse bei Prozesswechseln.
2. **Locators und Eingaben.** Komplette ARIA-Namen und Rollen, Frames, Shadow DOM, mehrere Treffer, vollständige Tastaturbelegung, Zwischenablage, Dateiauswahl, Drag-and-drop, Touch, koordinierte Animationen und alle Auto-Wait-Regeln anhand der Originaltests abgleichen. Ohne explizite Position wird der sichtbare Mittelpunkt bevorzugt. Verdeckt eine Scrollleiste das Ziel, prüft der Treiber eine weitere Position. Änderungen zwischen letzter Prüfung und Mausklick bleiben möglich.
3. **Kontexte, Netzwerk und API-Tests.** Cookie- und Storage-State-APIs, Berechtigungen, Geolocation und APIRequestContext weiter abgleichen. Der Offline-Modus ist für Seiten und Popups geprüft. Worker, Proxy, vollständige Geräteprofile, HAR und WebSocket-Routing bleiben offen. WebSocket-Nachrichten lassen sich bereits beobachten. Das Speichern virtueller Testdaten deckt noch keine WebAuthn-Anmeldung ab. Alle drei Engines unterstützen `goto` mit HTTP-Antwort, Request- und Response-Ereignisse und Routen mit `fallback`. Ein Callback kann den Browser noch nicht direkt steuern. Die unterstützten Browseroptionen sind begrenzt.
4. **Test-Runner.** Projektkonfiguration, projektabhängige Suchmuster, vollständige Fixtures, dynamische Lastverteilung für geteilte Browser, Abhängigkeiten, Sharding, Wiederholungen auf Suite-Ebene und Reporter ergänzen. `--project` kennt die drei eingebauten Browsernamen. Parallele Worker und Browserwiederverwendung sind für einzelne Dateien und Verzeichnisse implementiert. Hooks laufen pro Test. Der lokale JSON-Bericht und die TypeScript-Bindung decken nur einen Teil des Originals ab.
5. **Diagnose und Werkzeuge.** Tracing, Trace Viewer, Video, Screenshot-Vergleich, Inspector, Recorder, Codegen, HTML-Berichte, UI-Modus, CLI, MCP und Erweiterungen haben noch keine vollständige Entsprechung. Gleiches gilt für Android, Electron und weitere Zielplattformen.
6. **Kompatibilität.** Die lokale Schnittstelle zwischen JS und Blood verwendet eigene JSON-Zeilen. Die 325 Playwright-Protokollbefehle und 66 Ereignisse müssen für bestehende fremde Clients separat implementiert und geprüft werden. Keine Kompatibilität mit einem Playwright-Server voraussetzen.

Die Vergleichssuite enthält ausschließlich vollständige Dateien. Weitere Einzelproben zeigten Lücken außerhalb der Tabelle, etwa bei Worker-Ereignissen, der Geräteauswahl, der Nutzung persistenter Browserprofile (`DO-043`, `DO-044`) und bei Tests, die direkt auf interne Objekte des Microsoft-Treibers zugreifen. Ein Eintrag mit `partial` belegt keine vollständige Unterstützung aller Optionen oder Sprachbindungen.

Der separate Vergleich mit Chrome for Testing hat einen Unterschied zur Chromium Headless Shell sichtbar gemacht. Verschachtelte Frames eines anderen Ursprungs können in einem eigenen Renderer laufen. Der Treiber ordnet dessen Ausführungskontexte jetzt der richtigen Seite zu und überträgt Sprache, Zeitzone und User-Agent vor dem ersten Skript. Die lokale Prüfung umfasste auch Google Chrome 159 auf dem Mac.

Die Linux-CI prüft den Treiber, Runner, HTTP-Client, den eingebetteten DOM-Helfer, Typen und die Integration mit Chromium. Die vollständige Vergleichssuite mit allen drei Engines läuft separat auf dem Mac.

Für jede weitere Gruppe die relevanten vollständigen Upstream-Specs in [tools/conformance.py](tools/conformance.py) aufnehmen und in allen betroffenen Browsern ausführen. Fehler nicht als bestanden markieren, nur weil die API vorhanden ist. Die Statusdatei wird bewusst getrennt vom Testinventar geführt.

## Beobachtungen

Bei der Einbindung separater Chromium-Renderer lief `WS-014` zunächst in ein Zeitlimit. Der Treiber beobachtet pausierte Frame-Prozesse jetzt gezielt bei aktiver Emulation und verarbeitet deren Ereignisse auch ohne weiteren Seitenaufruf. Der vollständige WebSocket-Test bestand anschließend mit 42 erfolgreichen Ausführungen und drei Auslassungen.

Bei einem späteren lokalen Clienttest erreichte ein WebKit-Download nach einem Prozesswechsel einmal das Zeitlimit. Fünf direkte Wiederholungen und die folgende vollständige Projektprüfung bestanden. Die genaue Ursache ist offen.

In einem ersten Lauf mit 107 Dateien gab es drei unerwartete Fehler. Chromium meldete bei `NE-017` die Formularanfrage zu spät. Bei Links und Formularen beendet eine einzelne leere Ereignisabfrage jetzt nicht mehr das gesamte Wartefenster. WebKit brach bei `RO-126` und `PA-007` während `closeContext` ab. Beide macOS-Absturzberichte zeigten einen Fehler beim Entfernen eines Beobachters in der Screen-Time-Komponente von `WKWebView`. In je zwölf Wiederholungen mit drei Workern bestanden alle drei Fälle. Die drei vollständigen betroffenen Dateien ergaben anschließend 186 bestandene Fälle, fünf Auslassungen und einen erwarteten Fehler. Für die sporadischen WebKit-Abstürze ist die Ursache weiter offen.

Bei hoher paralleler Last auf dem Mac liefen einzelne Firefox-Fälle in ein Zeitlimit (`LO-180`, `SE-088`, `SE-093`). Bei `SE-135` endete die Verbindung zum Testprozess. 180 Wiederholungen des Zwei-Frame-Ablaufs aus `LO-180` in drei Firefox-Prozessen blieben fehlerfrei. Alle vier Originaltests und der Reload-Test `EV-022` bestanden anschließend je sechsmal mit zwei Workern. Die genaue Ursache der sporadischen Zeitüberschreitungen und des Verbindungsabbruchs ist offen.

Bei WebKit setzt der Treiber das Farbschema beim Zurücksetzen auf hell, wie im Referenztest `EM-004` erwartet. Microsoft Playwright 1.66.1 wechselte auf diesem Mac bei `colorScheme: null` zurück zum dunklen Systemdesign.

Der Test für ein beim Hover ersetztes Element fiel im optionalen Schnellmodus (`BLOOD_FAST_FRAMES=1`) unter Last einmal aus. In über 140 Wiederholungen trat das nicht erneut auf. Die Ursache ist ungeklärt.

Zwei Hover-Tests fielen in einem früheren schnellen Durchlauf aus. Die aktuelle Version prüft vor dem Drücken auch die tatsächlich eingetroffene Mausbewegung oder den Hover-Zustand. In einem weiteren Versuch lieferte WebKit bei einem symbolischen Link auf die HTML-Datei einen falsch dekodierten Titel. Das Beispiel enthält nun eine reguläre Datei. Die letzten Prüfläufe waren grün. Daraus folgt keine Garantie gegen sporadische Fehler.

Firefox gibt auf diesem Mac beim Start und Beenden vereinzelt Sandbox- und Juggler-Diagnosen auf stderr aus. Die Sandbox bleibt aktiv. Der Prozess beendet sich nach Freigabe der Eingabe-Pipe mit Status 0. Die Tests verifizieren die Browserergebnisse und das Beenden des Treibers.
