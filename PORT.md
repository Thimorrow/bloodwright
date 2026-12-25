# Stand des Ports

Referenz ist der Commit `4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd` von [microsoft/playwright](https://github.com/microsoft/playwright/tree/4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd). Geprüft wurde am 25.12.2026 lokal auf Apple Silicon.

## Nachweise

| Prüfung | Lokales Ergebnis |
| --- | --- |
| Blood-Treiber | 52 Tests in beiden Chromium-Modi, siehe Beobachtungen zum Schnellmodus |
| Blood-Runner | 27 Tests bestanden. Zusätzlich Fehler, Wiederholung, Filter, Sharding und Browserwiederverwendung über TypeScript geprüft |
| Client | 71 Tests bestanden, darunter Integrationstests mit allen drei Browsern |
| Identische TS-Spec | Je 6 Ausführungen mit dem eigenen Runner und der Originalversion bestanden |
| Microsoft-Specs, drei Browser | 9 vollständige Dateien zu Locators, Formularen und Selektoren. 510 bestanden, 6 von Microsoft plattformspezifisch übersprungen |
| Microsoft-Specs, nur Chromium | 18 weitere Dateien. 398 bestanden, 23 nicht bestanden, 1 übersprungen. Die Lücken liegen bei Konsolen- und `pageerror`-Ereignissen (20 von 34 Fällen offen) und drei Fällen von `page.evaluate` |
| Inventar | 82 Klassen, 797 Methodeneinträge, 325 Protokollbefehle und 549 Spec-Dateien. Die Statusdatei kennzeichnet umgesetzte Methoden als teilweise kompatibel |

Die [Agentenschnittstelle](AGENT-PROTOCOL.md) wurde über JSON-Zeilen mit den drei Engines und über MCP mit Chromium geprüft. Die zusätzliche Packlisten-Suite besteht in allen drei Browsern mit je sechs Tests.

Die übrigen Spec-Dateien wurden nicht als vollständige Dateien gegen den Port ausgeführt. Die Testzahlen sind keine Schätzung des Fertigstellungsgrades.

## Bekannte Einschränkungen und weitere Arbeit

1. **Ereignisse und Lebenszyklus.** Der Treiber ordnet Befehle seriell an. Dauerhafte Verarbeitung mehrerer Sitzungen, spontane Navigationen, Popups, abgebrochene Anfragen, Dialoge, Downloads, Worker, Browserabstürze und Wiederverbindung fehlen ganz oder teilweise. Ein Wechsel des WebKit-Prozesses während einer Navigation ist noch nicht umfassend behandelt.
2. **Locators und Eingaben.** Komplette ARIA-Namen und Rollen, Frames, Shadow DOM, mehrere Treffer, vollständige Tastaturbelegung, Zwischenablage, Dateiauswahl, Drag-and-drop, Touch, koordinierte Animationen und alle Auto-Wait-Regeln anhand der Originaltests abgleichen. Derzeit ist der sichtbare Mittelpunkt das Klickziel. Änderungen zwischen letzter Prüfung und Mausklick bleiben möglich.
3. **Kontexte, Netzwerk und API-Tests.** Cookie- und Storage-State-APIs, Berechtigungen, Geolocation, Offlinebetrieb, Proxy, Geräteprofile, APIRequestContext, HAR und WebSockets ergänzen. Die ersten Route-Callbacks laufen in Chromium nur während eines Treiberbefehls. Die unterstützten Browseroptionen sind begrenzt.
4. **Test-Runner.** Projektkonfiguration, Testsuche, vollständige Fixtures, dynamische Lastverteilung für geteilte Browser, Abhängigkeiten, Sharding, Wiederholungen auf Suite-Ebene und Reporter ergänzen. Parallele Worker und Browserwiederverwendung sind für explizit angegebene Dateien implementiert. Hooks laufen pro Test. Der lokale JSON-Bericht und die TypeScript-Bindung decken nur einen Teil des Originals ab.
5. **Diagnose und Werkzeuge.** Tracing, Trace Viewer, Video, Screenshot-Vergleich, Inspector, Recorder, Codegen, HTML-Berichte, UI-Modus, CLI, MCP und Erweiterungen haben noch keine vollständige Entsprechung. Gleiches gilt für Android, Electron und weitere Zielplattformen.
6. **Kompatibilität.** Die lokale Schnittstelle zwischen JS und Blood verwendet eigene JSON-Zeilen. Die 325 Playwright-Protokollbefehle und 66 Ereignisse müssen für bestehende fremde Clients separat implementiert und geprüft werden. Keine Kompatibilität mit einem Playwright-Server voraussetzen.

Für jede weitere Gruppe die relevanten vollständigen Upstream-Specs in [tools/conformance.py](tools/conformance.py) aufnehmen und in allen betroffenen Browsern ausführen. Fehler nicht als bestanden markieren, nur weil die API vorhanden ist. Die Statusdatei wird bewusst getrennt vom Testinventar geführt.

## Beobachtungen

Der Test für ein beim Hover ersetztes Element fiel im optionalen Schnellmodus (`BLOOD_FAST_FRAMES=1`) unter Last einmal aus. In über 140 Wiederholungen trat das nicht erneut auf. Die Ursache ist ungeklärt.

Zwei Hover-Tests fielen in einem früheren schnellen Durchlauf aus. Die aktuelle Version prüft vor dem Drücken auch die tatsächlich eingetroffene Mausbewegung oder den Hover-Zustand. In einem weiteren Versuch lieferte WebKit bei einem symbolischen Link auf die HTML-Datei einen falsch dekodierten Titel. Das Beispiel enthält nun eine reguläre Datei. Die letzten Prüfläufe waren grün. Daraus folgt keine Garantie gegen sporadische Fehler.

Firefox gibt auf diesem Mac beim Start und Beenden vereinzelt Sandbox- und Juggler-Diagnosen auf stderr aus. Die Sandbox bleibt aktiv. Der Prozess beendet sich nach Freigabe der Eingabe-Pipe mit Status 0. Die Tests verifizieren die Browserergebnisse und das Beenden des Treibers.
