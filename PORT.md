# Stand des Ports

Referenz ist der Commit `4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd` von [microsoft/playwright](https://github.com/microsoft/playwright/tree/4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd). Geprüft wurde am 26.12.2026 lokal auf Apple Silicon mit Blood 0.0.23 und Node 25.9.0. Die Playwright-Builds waren Chromium Headless Shell 161.0.8219.4 (1260), Firefox 162.0.1 (1589) und WebKit 27.2 (2413).

Für Chromium verwenden die lokale Prüfung und die Linux-CI die Headless Shell aus `./pw install`. Mit separat installiertem Google Chrome 159.0.8154.113 auf macOS scheiterten drei CDP-Tests beim Warten auf die Portdatei und ein Test für Handles in verschachtelten Frames unterschiedlicher Herkunft. Diese Einschränkungen bleiben bei einem eigenen `CHROMIUM`-Pfad relevant.

## Nachweise

| Prüfung | Lokales Ergebnis |
| --- | --- |
| Blood-Treiber | 72 Tests in jedem der beiden Chromium-Modi, siehe Beobachtungen zum Schnellmodus |
| Blood-Runner | 43 Tests bestanden. Zusätzlich Fehler, Wiederholung, Filter, Sharding und Browserwiederverwendung über TypeScript geprüft |
| HTTP-API | 11 native Tests bestanden |
| Client | 572 Tests bestanden, einer übersprungen (mobiles Firefox-Profil) |
| Identische TS-Specs für Gästeliste und Datei-Import | Je 12 Ausführungen mit dem eigenen Runner und der Originalversion bestanden |
| Microsoft-Specs, Chromium | Alle 23 zuvor offenen Fälle bestanden. In den ursprünglichen 18 Dateien bestanden damit 421 Fälle, einer wurde übersprungen |
| Inventar | 82 Klassen, 797 Methodeneinträge, 325 Protokollbefehle und 549 Spec-Dateien. 588 Methodeneinträge sind als teilweise umgesetzt erfasst. Eine vollständige Prüfung aller Optionen und Sprachvarianten steht aus |

Die [Agentenschnittstelle](AGENT-PROTOCOL.md) wurde über JSON-Zeilen mit den drei Engines und im lokalen MCP-Modus mit allen drei Browsern geprüft. Die zusätzliche Packlisten-Suite besteht in allen drei Browsern mit je sechs Tests.

### Abdeckung nach Datei

Die Testsuche hat alle 549 Originaldateien mit 9.610 Testfällen eingelesen. Für 279 Dateien mit 4.307 unterschiedlichen Fällen liegen vollständige Läufe vor. Einschließlich der Browservarianten sind es 11.353 Ergebnisse. 270 Dateien sind bisher nur erfasst. Der [Bericht pro Datei](evidence/test-files.json) trennt diese Gruppen. Vier Dateien mit Fehlern im großen Lauf blieben in der Liste der offenen Dateien. Bei zwei getrennten Nachprüfungen bestanden jeweils 467 Tests. Die Referenz ließ jeweils dieselben zehn Tests aus. Diese Nachprüfungen ersetzen keine ursprünglichen Ergebnisse.

| Gruppe | Dateien | Bestanden | Übersprungen | Erwarteter Fehler | Unerwarteter Fehler |
| --- | ---: | ---: | ---: | ---: | ---: |
| Page und Library in drei Browsern | 190 | 10.372 | 174 | 17 | 6 |
| Runner und Ereignisse | 58 | 564 | 0 | 0 | 0 |
| CLI mit Chromium | 18 | 122 | 0 | 0 | 0 |
| MCP mit Chromium | 9 | 58 | 0 | 0 | 0 |
| Chromium, CDP, Coverage und Tracing | 4 | 40 | 0 | 0 | 0 |

Nach `./pw install --reference` lässt sich der Umfang mit `./pw conformance --all-suites --workers 4 --report matrix` prüfen. Die fünf Gruppen werden [getrennt validiert](tools/suite_evidence.py). Die vorliegenden Ergebnisse stammen aus separaten Läufen der vollständigen Gruppen. Die Browsergruppe lief in einer isolierten Kopie vor den letzten Änderungen an den Firefox-Ereignissen und der CSS-Abdeckung. Sechs unerwartete Ergebnisse verhindern einen grünen Gesamtbericht. Die erste Prüfung und der erneute Lauf der betroffenen Dateien sind [getrennt dokumentiert](evidence/follow-up.json). Die Prüfläufe für den Runner verwenden einen eigenen [Adapter](tools/reference-inline.md) für temporäre Projekte. Der MCP-Testmodus kann Dateien in einem isolierten Ordner erzeugen. Das öffentliche `./pw mcp` bietet standardmäßig `browser_step`. Mit `--origin` sind 17 einzelne Werkzeuge für lokale Anwendungen verfügbar. Sie liefern ihre Ergebnisse direkt über die Standardausgabe.

Alle 136 Dateien in `tests/page`, 78 von 164 in `tests/library`, 38 von 100 in `tests/playwright-test` und 27 von 102 in `tests/mcp` sind in den Gruppen enthalten. Die übrigen Verzeichnisse umfassen Android, Electron, Erweiterungen, Installation, Bildwerkzeuge und Stresstests. Die TypeScript-Anbindung benötigt weiterhin Node.

### Lokaler Vergleich mit der gepinnten Referenz

Die [lokale Vergleichsmatrix](tools/parity.md) trennt die Testsuche von der Ausführung ausgewählter Dateien. Sie vergleicht dieselben Testfälle pro Browser und protokolliert fehlende Ergebnisse, Referenzfehler und Infrastrukturausfälle separat. Die DOM-Gruppe umfasst 231 Fälle in zehn Dateien je Browser, die Ereignisgruppe 57 Fälle in 20 Dateien. Acht DOM-Dateien und die Ereignisgruppe überschneiden sich mit der historischen Matrix. Die beiden Generator-Dateien mit 105 Fällen sind neu.

### Separater Linux-Lauf für `baseURL`

Die Erweiterung baut auf Entwurf [#1](https://github.com/Thimorrow/bloodwright/pull/1) mit Stand `fedd39f303091ef6143055cc817c0fbdb00f972e` auf. Dieser Lauf ist in der historischen Matrix oben nicht enthalten. Mit den eingangs genannten Versionen bestanden in der unveränderten Datei `library/browsercontext-base-url.spec.ts` alle acht Fälle in Chromium und je sieben in Firefox und WebKit. Dort scheiterte jeweils `NA-091`, da `launchPersistentContext()` nur Chromium unterstützt. Die vollständige Datei gehört deshalb zur Chromium-Gruppe. Mit `./pw conformance library/browsercontext-base-url` lassen sich alle 24 Ausführungen prüfen.

### Separater Linux-Lauf für Videoaufnahmen

Die unveränderte Datei `library/video.spec.ts` lief unter Ubuntu 24.04 (x86_64) mit den eingangs genannten Versionen. Sie gehört noch zu keiner Gruppe der Matrix. `VI-030` prüft das Video erfolgreich und scheitert danach am Trace, da dieser Einzelbilder als PNG statt JPEG speichert. `VI-021` benötigt `launchPersistentContext()`, das nur Chromium unterstützt. Microsoft überspringt in Firefox `VI-014` und `VI-020`.

| Browser | Bestanden | Übersprungen | Fehlgeschlagen |
| --- | ---: | ---: | --- |
| Chromium | 30 | 0 | `VI-030` |
| Firefox | 27 | 2 | `VI-021`, `VI-030` |
| WebKit | 29 | 0 | `VI-021`, `VI-030` |

### Nachprüfung des zusammengeführten Stands am 26.12.2026

Der neu gebaute Blood-Runner führte sieben unveränderte Microsoft-Dateien aus dem oben genannten Commit aus. Pro Browser bestanden alle elf Locator-Tests. In den vier Dateien mit den sechs zuvor unerwarteten Ergebnissen bestanden bei Chromium und Firefox jeweils 156 Tests, jeweils drei wurden übersprungen. Bei WebKit bestanden 155 Tests, vier wurden übersprungen. Jeder Fall hatte genau einen Versuch. Die beiden Läufe sind in der Matrix oben bereits als Testfälle enthalten und werden nicht erneut gezählt. Der vollständige Lauf über 190 Dateien bleibt offen.

```sh
./pw conformance --report locators
./pw conformance page-set-input-files page-drag page-expose-function page-click --report regression
```

### Microsoft-Tests

`./pw conformance --extended` prüft alle 136 Dateien aus `tests/page` und 54 aus `tests/library`. Die 3.523 Fälle pro Browser umfassen unter anderem Navigation und Verlauf, Frames, HTTP-Routen, WebSockets, Downloads, Speicherzustände, Uploads, Touch-Eingaben, ARIA-Snapshots und Assertions. Der Runner verwendet drei Worker, frische Kontexte und lokale Server mit den Testdateien der Referenzversion. Der Host stellt die benötigten Fixtures und den YAML-Vergleich für Snapshots bereit. Das Zeitlimit liegt bei 15 Sekunden pro Test. Die Dateien werden vor dem Start mit dem Referenzcommit verglichen. Die Testzahlen sagen nichts über die übrigen Playwright-Dateien aus.

| Browser | Bestanden | Übersprungen | Erwarteter Fehler | Unerwarteter Fehler |
| --- | ---: | ---: | ---: | ---: |
| Chromium | 3.482 | 31 | 6 | 4 |
| Firefox | 3.435 | 85 | 2 | 1 |
| WebKit | 3.455 | 58 | 9 | 1 |
| Gesamt | 10.372 | 174 | 17 | 6 |

Die Tabelle zeigt den ersten Versuch je Fall und Browser im Lauf mit 190 Dateien. Die sechs unerwarteten Ergebnisse umfassen vier Zeitüberschreitungen und zwei Fehler beim Beenden von Testprozessen. Die Zeitüberschreitungen betrafen drei Uploads mit 200 MiB und das Entfernen eines Frames in Firefox. Die beiden Prozessfehler traten in Chromium bei Drag-and-drop und einer Seitenbindung auf. Der Runner ergänzt bei einem späteren Prozessfehler jetzt den Exitcode, das Signal oder den fehlenden Abschlussstatus. Die genaue Ursache der sechs Fehler ist noch ungeklärt. Der Firefox-Fall `CL-069` bestand in zehn weiteren Versuchen mit jeweils einem frischen Browser.

Microsoft markiert `ER-003` für WebKit als erwarteten Fehler. Die Fehlermeldung enthält die Seitenadresse statt des per `sourceURL` angegebenen Skriptnamens. Weitere erwartete Fehler betreffen Zahleneingaben in WebKit, POST-Daten und Cookie-Header. Die [Ergebnisdatei](evidence/conformance.json) listet Fallzahlen pro Datei, Ausnahmen und die 23 zuvor offenen Fälle auf.

Alle 23 Fälle bestanden in allen drei Browsern. Sie betreffen drei Fälle von `page.evaluate`, elf Konsolentests und neun Fälle von `pageerror`. Dazu gehören verschachtelte Aufrufe, der Abbruch beim Entfernen eines Frames, die Argumente von Konsolenausgaben und die Fehlerhistorie nach einer Navigation. Die [Client-Dokumentation](client/README.md) beschreibt die unterstützten Aufrufe und ihre Grenzen.

## Lokaler Kompatibilitätsabgleich

Mit [X-Ray](tools/xray.md) lassen sich Typen, Laufzeitproben und ausgewählte Originaltests separat vergleichen. Die Tabellen oben dokumentieren frühere Läufe. Ein neuer Scan ersetzt diese Nachweise nicht automatisch.

- `Locator.normalize()` erzeugt aus einem aktuellen Treffer einen wiederverwendbaren Locator. Abgelaufene ARIA-Referenzen bleiben ungültig.
- `BrowserContext.backgroundPages()` liefert wie die Referenz eine leere Liste. Service Worker werden unter Chromium verfolgt. Die zugehörigen Ereignisse und `context.tracing` sind typisiert.
- HTTP-Anfragen akzeptieren `signal`. Der Abbruch beendet nur die betroffene Anfrage und gibt ihren Worker frei. Eine abgebrochene Anfrage in der Warteschlange darf keinen später zugewiesenen Worker beenden.
- Bei einer erneuten Verbindung zu einem im selben Prozess gestarteten Chromium-Server kann die interne Kontextwiederverwendung eine leere Seite im frischen Kontext bereitstellen. Sie übernimmt weder den vorherigen Kontext noch dessen Inhalte. Das gilt nur für die interne Wiederverwendung aufeinanderfolgender lokaler Verbindungen.

### Einzelprüfungen vom 27.12.2026

Von 43 Dateien mit zuvor gemischten Ergebnissen bestanden 42 vollständig. Die einzelnen Chromium-Nachläufe enthalten 903 bestandene Fälle und einen Fehler. Die 702 zuvor bestandenen Tests blieben grün, 201 kamen dazu. Die Läufe verteilen sich über mehrere Integrationsstände. Die vier Fälle aus dem Docker-Fixture liefen lokal auf dem Mac mit einem Loopback-Server und einem separat durch Playwright erzeugten Vergleichsbild. Sie belegen keine Ausführung in Docker.

Auf macOS mit Blood 0.0.24 und Node 25.9.0 bestanden 369 unveränderte Tests in 14 Dateien zu Runner und Reportern. Sechs weitere Dateien zu UI, Inspector und DebugController bestanden mit 109 Tests. Diese Nachläufe verwenden Chromium 1260. Sie überschneiden sich mit den bisherigen Prüfungen und werden nicht zur historischen Matrix addiert.

Für den Test mit sichtbarem Browser und die Profilsperren ist die vollständige Chrome-for-Testing-Installation nötig. [Die Browserauswahl](tools/engines.sh) sucht nach Build 1260. Ein eigener Pfad kann über `BLOOD_CHROMIUM_FULL` gesetzt werden. Die anderen Chromium-Tests können weiter die Headless Shell verwenden.

In `library/heap.spec.ts` bestehen elf von zwölf Tests. [Der Heap-Adapter](tools/reference-heap.mjs) erfasst die aktiven JS-Kanäle und die Objekte, über die Bloodwright Anfragen und Antworten verarbeitet. Er misst keinen nativen Blood-Speicher. LE-009 zählt bei Playwright zusätzlich fünf Prototypen abgeleiteter Klassen. Bloodwright verwendet eine gemeinsame Kontextklasse und meldet eine Instanz. Für den Vergleich bleiben die Originalerwartungen unverändert. Ein [separater Test](client/test/context-heap-native.test.js) prüft in einem laufenden Browser, dass sechs geschlossene Kontexte und Seiten keine weiteren JavaScript-Instanzen zurücklassen.

## Bekannte Einschränkungen und weitere Arbeit

1. **Ereignisse und Lebenszyklus.** Der Treiber verarbeitet Befehle nacheinander. Während `evaluate` auf ein Promise wartet, können weitere Befehle ausgeführt werden. Popups und auch verschachtelte Frames anderer Herkunft sind unterstützt. Chromium unterstützt temporäre persistente Profile und Verbindungen über CDP. Beim Wechsel des Firefox-Dokuments entfernt der Treiber die zugehörigen Worker vor der Navigationsmeldung. Weitere Arbeit erfordern Worker in Service- und Shared-Worker-Szenarien, Wiederverbindung und die Ereignisreihenfolge bei Prozesswechseln.
2. **Locators und Eingaben.** Komplette ARIA-Namen und Rollen, Frames, Shadow DOM, mehrere Treffer, vollständige Tastaturbelegung, Zwischenablage, Dateiauswahl, Drag-and-drop, Touch, koordinierte Animationen und alle Auto-Wait-Regeln anhand der Originaltests abgleichen. Ohne explizite Position wird der sichtbare Mittelpunkt bevorzugt. Verdeckt eine Scrollleiste das Ziel, prüft der Treiber eine weitere Position. Änderungen zwischen letzter Prüfung und Mausklick bleiben möglich.
3. **Kontexte, Netzwerk und API-Tests.** Cookie- und Storage-State-APIs, Berechtigungen, Geolocation und APIRequestContext weiter abgleichen. Der Offline-Modus umfasst Seiten, Popups und in Chromium auch Service Worker. Die Option `proxy` gilt in allen drei Engines für Browser, Kontexte und deren API-Anfragen. SOCKS-Anmeldung lehnt sie wie Playwright ab. `clientCertificates` besteht `client-certificates.spec.ts` in Chromium vollständig. In Firefox bestehen alle Fälle außer dem für Chromium bestimmten `CC-037`. Unter macOS wird diese Browseroption für WebKit abgelehnt, weil der Browser lokale Verbindungen am Proxy vorbeiführen kann. Bei API-Anfragen an `http://`-Adressen fehlt gegenüber HTTPS-Proxys die ALPN-Aushandlung (`PR-046`). HAR-Dateien lassen sich mit `recordHar` und `routeFromHAR` aufzeichnen und wiedergeben. `tracing.startHar` und HAR für `APIRequestContext` fehlen. Die vollständige Geräteemulation bleibt offen. WebSocket-Nachrichten lassen sich beobachten, ändern und weiterleiten. Das Speichern virtueller Testdaten deckt noch keine WebAuthn-Anmeldung ab. Alle drei Engines unterstützen `goto` mit HTTP-Antwort, Request- und Response-Ereignisse und Routen mit `fallback`. Ein Callback kann den Browser noch nicht direkt steuern. Die unterstützten Browseroptionen sind begrenzt.
4. **Test-Runner.** Die [öffentliche CLI](runner/README.md) unterstützt zusätzlich zu Workern, Browserwiederverwendung, Filtern, Wiederholungen, Sharding und Ressourcensperren auch globale Hooks, Webserver, Projektabhängigkeiten und lokale Reporter. Separate Prüfungen decken [Start und Aufräumen](tools/runner-lifecycle-test.mjs), [Berichte und Wiederholungen](tools/runner-report-test.mjs) und [automatische Traces und Screenshots](tools/runner-artifacts-test.mjs) ab. Die Originaltests für temporäre Projekte verwenden weiterhin den [Testadapter](tools/reference-inline.md). Ihre Ergebnisse belegen keine vollständige Unterstützung der öffentlichen CLI.
5. **Diagnose und Werkzeuge.** Chromium kann Leistungstraces mit Screenshots und eigenen Kategorien aufzeichnen. Die lokalen Testadapter zeigen Trace-Archive, Live-Ausgaben und Netzwerkdaten im UI-Modus an. Traces fehlgeschlagener Tests lassen sich ohne Projekt und Server über `trace open` untersuchen. DOM-Snapshots enthalten sie nur in Chromium. Trace Viewer und UI-Modus in der öffentlichen CLI bleiben offen. Der Screenshot-Vergleich legt Vorlagen an und aktualisiert sie. Der Pixelvergleich von WebP und JPEG und der interne SSIM-Vergleich fehlen. Videos lassen sich über `recordVideo` in allen drei Browsern aufnehmen. `showActions` fehlt dafür noch. Inspector, Recorder, Codegen, HTML-Berichte, CLI, MCP und Erweiterungen sind noch unvollständig. Gleiches gilt für Android, Electron und weitere Zielplattformen.
6. **Kompatibilität.** Die lokale Schnittstelle zwischen JS und Blood verwendet eigene JSON-Zeilen. Die 325 Playwright-Protokollbefehle und 66 Ereignisse müssen für bestehende fremde Clients separat implementiert und geprüft werden. Keine Kompatibilität mit einem Playwright-Server voraussetzen.

Die Vergleichssuite enthält ausschließlich vollständige Dateien. Weitere Einzelproben zeigten Lücken außerhalb der Tabelle, etwa bei Worker-Ereignissen, der Geräteauswahl, der Nutzung persistenter Browserprofile (`DO-043`, `DO-044`) und bei Tests, die direkt auf interne Objekte des Microsoft-Treibers zugreifen. Ein Eintrag mit `partial` belegt keine vollständige Unterstützung aller Optionen oder Sprachbindungen.

Der separate Vergleich mit Chrome for Testing hat einen Unterschied zur Chromium Headless Shell sichtbar gemacht. Verschachtelte Frames eines anderen Ursprungs können in einem eigenen Renderer laufen. Der Treiber ordnet dessen Ausführungskontexte jetzt der richtigen Seite zu und überträgt Sprache, Zeitzone und User-Agent vor dem ersten Skript. Die lokale Prüfung umfasste auch Google Chrome 159 auf dem Mac.

Die Linux-CI prüft den Treiber, Runner, HTTP-Client, den eingebetteten DOM-Helfer, Typen und die Integration mit Chromium. Die vollständige Vergleichssuite mit allen drei Engines läuft separat auf dem Mac.

Für jede weitere Gruppe die relevanten vollständigen Upstream-Specs in [tools/conformance.py](tools/conformance.py) aufnehmen und in allen betroffenen Browsern ausführen. Fehler nicht als bestanden markieren, nur weil die API vorhanden ist. Die Statusdatei wird bewusst getrennt vom Testinventar geführt.

## Beobachtungen

Bei einem Zwischenstand mit 181 Dateien meldete WebKit bei `NA-097` einmal einen Fehler in `FetchEvent.respondWith`. In 50 gezielten Versuchen und im folgenden Lauf mit 14 Dateien ließ sich das nicht wiederholen. Die Ursache bleibt offen. Beim Wechsel eines Firefox-Frames war übergangsweise kein Ausführungskontext vorhanden. Der Client liest in dieser Situation nun ausstehende Browserereignisse, bevor er den Frame erneut prüft.

Ein nativer Runner-Test für gleichzeitige Zeitüberschreitungen und Startfehler fiel unter Last einmal aus. Sechs Wiederholungen mit der unveränderten 200-ms-Frist über die CLI und ein isolierter nativer Lauf bestanden. Die genaue Ursache ist offen.

Der erste Lauf mit 189 Dateien ergab 10.331 bestandene Fälle, 173 Auslassungen, 17 erwartete Fehler und neun unerwartete Fehler. Beim erneuten Prüfen aller acht betroffenen Dateien und der neuen Datei für den Eingabefokus bestanden 903 Fälle. Die Referenz ließ 18 Fälle aus. Der [Verlauf pro Fehler](evidence/follow-up.json) enthält beide Ergebnisse. Bei `FR-023` versuchte Chromium, sich während eines Frame-Wechsels ein zweites Mal mit dem Renderer zu verbinden. Bei `WO-001` meldete Firefox einen Worker des abgelösten Dokuments. Für vier Zeitüberschreitungen in Firefox und drei Fehler beim Beenden von Chromium-Testprozessen ist die Ursache offen.

Ein Clienttest verlor bei schneller Navigation eine CSS-Datei aus dem Coverage-Bericht. Der Chromium-Treiber verarbeitet bei aktivierter seitenübergreifender CSS-Abdeckung jetzt die ausstehenden Antworten, bevor er die Seite verlässt. Zwölf Wiederholungen und die gesamte Coverage-Testdatei bestanden anschließend.

Bei der Einbindung separater Chromium-Renderer lief `WS-014` zunächst in ein Zeitlimit. Der Treiber beobachtet pausierte Frame-Prozesse jetzt gezielt bei aktiver Emulation und verarbeitet deren Ereignisse auch ohne weiteren Seitenaufruf. Der vollständige WebSocket-Test bestand anschließend mit 42 erfolgreichen Ausführungen und drei Auslassungen.

Bei einem späteren lokalen Clienttest erreichte ein WebKit-Download nach einem Prozesswechsel einmal das Zeitlimit. Fünf direkte Wiederholungen und die folgende vollständige Projektprüfung bestanden. Die genaue Ursache ist offen.

In einem ersten Lauf mit 107 Dateien gab es drei unerwartete Fehler. Chromium meldete bei `NE-017` die Formularanfrage zu spät. Bei Links und Formularen beendet eine einzelne leere Ereignisabfrage jetzt nicht mehr das gesamte Wartefenster. WebKit brach bei `RO-126` und `PA-007` während `closeContext` ab. Beide macOS-Absturzberichte zeigten einen Fehler beim Entfernen eines Beobachters in der Screen-Time-Komponente von `WKWebView`. In je zwölf Wiederholungen mit drei Workern bestanden alle drei Fälle. Die drei vollständigen betroffenen Dateien ergaben anschließend 186 bestandene Fälle, fünf Auslassungen und einen erwarteten Fehler. Für die sporadischen WebKit-Abstürze ist die Ursache weiter offen.

Bei hoher paralleler Last auf dem Mac liefen einzelne Firefox-Fälle in ein Zeitlimit (`LO-180`, `SE-088`, `SE-093`). Bei `SE-135` endete die Verbindung zum Testprozess. 180 Wiederholungen des Zwei-Frame-Ablaufs aus `LO-180` in drei Firefox-Prozessen blieben fehlerfrei. Alle vier Originaltests und der Reload-Test `EV-022` bestanden anschließend je sechsmal mit zwei Workern. Die genaue Ursache der sporadischen Zeitüberschreitungen und des Verbindungsabbruchs ist offen.

Bei WebKit setzt der Treiber das Farbschema beim Zurücksetzen auf hell, wie im Referenztest `EM-004` erwartet. Microsoft Playwright 1.66.1 wechselte auf diesem Mac bei `colorScheme: null` zurück zum dunklen Systemdesign.

Der Test für ein beim Hover ersetztes Element fiel im optionalen Schnellmodus (`BLOOD_FAST_FRAMES=1`) unter Last einmal aus. In über 140 Wiederholungen trat das nicht erneut auf. Die Ursache ist ungeklärt. Der Modus bleibt bewusst Opt-in, weil ungedrosselte Frames die CPU bei parallelen Workern stark belasten und durch Timer bewegte Elemente weiterhin zu früh treffen können.

Zwei Hover-Tests fielen in einem früheren schnellen Durchlauf aus. Die aktuelle Version prüft vor dem Drücken auch die tatsächlich eingetroffene Mausbewegung oder den Hover-Zustand. In einem weiteren Versuch lieferte WebKit bei einem symbolischen Link auf die HTML-Datei einen falsch dekodierten Titel. Das Beispiel enthält nun eine reguläre Datei. Die letzten Prüfläufe waren grün. Daraus folgt keine Garantie gegen sporadische Fehler.

Firefox gibt auf diesem Mac beim Start und Beenden vereinzelt Sandbox- und Juggler-Diagnosen auf stderr aus. Die Sandbox bleibt aktiv. Der Prozess beendet sich nach Freigabe der Eingabe-Pipe mit Status 0. Die Tests verifizieren die Browserergebnisse und das Beenden des Treibers.
