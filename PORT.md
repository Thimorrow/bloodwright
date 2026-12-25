# Stand des Ports

Referenz ist der Commit `4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd` von [microsoft/playwright](https://github.com/microsoft/playwright/tree/4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd). Geprüft wurde am 25.12.2026 lokal auf Apple Silicon.

## Nachweise

| Prüfung | Lokales Ergebnis |
| --- | --- |
| Blood-Treiber | 18 Tests in beiden Chromium-Modi bestanden, darunter echte Klicks, Abdeckung, Zielwechsel, Timing, Bilddaten, geschlossene Kontexte und fehlerhafte Antwortfolgen |
| Blood-Runner | 12 Tests bestanden. Zusätzlich Fehler, Wiederholung, Filter und strenger Umgang mit instabilen Tests über TypeScript geprüft |
| Client | 11 Tests mit simuliertem Treiber und 7 Integrationstests mit echten Browsern bestanden |
| Identische TS-Spec | Je 6 Ausführungen mit dem eigenen Runner und der Originalversion bestanden |
| Microsoft-Specs | 11 Fälle aus 3 vollständigen Dateien, je 3 Browser, 33 bestanden, 0 Fehler und 0 Wiederholungen. [Einzelergebnisse](evidence/locators.json) |
| Inventar | 4 Tests bestanden. 82 Klassen, 797 Methodeneinträge, 276 Eigenschaften, 59 API-Ereignisse, 325 Protokollbefehle, 66 Protokollereignisse und 549 Spec-Dateien |
| Funktionsumfang | 121 Methodeneinträge als teilweise umgesetzt erfasst. Keine Methode ist pauschal als vollständig kompatibel eingestuft. |

Die [Agentenschnittstelle](AGENT-PROTOCOL.md) wurde über JSON-Zeilen mit den drei Engines und über MCP mit Chromium geprüft. Die zusätzliche Packlisten-Suite besteht in allen drei Browsern mit je sechs Tests.

Die drei geprüften Dateien messen Locators und Klicks. Die übrigen 546 Spec-Dateien wurden nicht als vollständige Dateien gegen den Port ausgeführt. Die Testzahlen sind keine Schätzung des Fertigstellungsgrades.

## Bekannte Einschränkungen und weitere Arbeit

1. **Ereignisse und Lebenszyklus.** Der Treiber ordnet Befehle seriell an. Dauerhafte Verarbeitung mehrerer Sitzungen, spontane Navigationen, Popups, abgebrochene Anfragen, Dialoge, Downloads, Worker, Browserabstürze und Wiederverbindung fehlen ganz oder teilweise. Ein Wechsel des WebKit-Prozesses während einer Navigation ist noch nicht umfassend behandelt.
2. **Locators und Eingaben.** Komplette ARIA-Namen und Rollen, Frames, Shadow DOM, mehrere Treffer, vollständige Tastaturbelegung, Zwischenablage, Dateiauswahl, Drag-and-drop, Touch, koordinierte Animationen und alle Auto-Wait-Regeln anhand der Originaltests abgleichen. Derzeit ist der sichtbare Mittelpunkt das Klickziel. Änderungen zwischen letzter Prüfung und Mausklick bleiben möglich.
3. **Kontexte, Netzwerk und API-Tests.** Cookie- und Storage-State-APIs, Berechtigungen, Geolocation, Offlinebetrieb, Proxy, Geräteprofile, APIRequestContext, HAR und WebSockets ergänzen. Die ersten Route-Callbacks laufen in Chromium nur während eines Treiberbefehls. Die unterstützten Browseroptionen sind begrenzt.
4. **Test-Runner.** Projektkonfiguration, Testsuche, vollständige Fixtures, dynamische Lastverteilung für geteilte Browser, Abhängigkeiten, Sharding, Wiederholungen auf Suite-Ebene und Reporter ergänzen. Parallele Worker und Browserwiederverwendung sind für explizit angegebene Dateien implementiert. Hooks laufen pro Test. Der lokale JSON-Bericht und die TypeScript-Bindung decken nur einen Teil des Originals ab.
5. **Diagnose und Werkzeuge.** Tracing, Trace Viewer, Video, Screenshot-Vergleich, Inspector, Recorder, Codegen, HTML-Berichte, UI-Modus, CLI, MCP und Erweiterungen haben noch keine vollständige Entsprechung. Gleiches gilt für Android, Electron und weitere Zielplattformen.
6. **Kompatibilität.** Die lokale Schnittstelle zwischen JS und Blood verwendet eigene JSON-Zeilen. Die 325 Playwright-Protokollbefehle und 66 Ereignisse müssen für bestehende fremde Clients separat implementiert und geprüft werden. Keine Kompatibilität mit einem Playwright-Server voraussetzen.

Für jede weitere Gruppe die relevanten vollständigen Upstream-Specs in [tools/conformance.py](tools/conformance.py) aufnehmen und in allen betroffenen Browsern ausführen. Fehler nicht als bestanden markieren, nur weil die API vorhanden ist. Die Statusdatei wird bewusst getrennt vom Testinventar geführt.

## Beobachtungen

Zwei Hover-Tests fielen in einem früheren schnellen Durchlauf aus. Die aktuelle Version prüft vor dem Drücken auch die tatsächlich eingetroffene Mausbewegung oder den Hover-Zustand. In einem weiteren Versuch lieferte WebKit bei einem symbolischen Link auf die HTML-Datei einen falsch dekodierten Titel. Das Beispiel enthält nun eine reguläre Datei. Die letzten Prüfläufe waren grün. Daraus folgt keine Garantie gegen sporadische Fehler.

Firefox gibt auf diesem Mac beim Start und Beenden vereinzelt Sandbox- und Juggler-Diagnosen auf stderr aus. Die Sandbox bleibt aktiv. Der Prozess beendet sich nach Freigabe der Eingabe-Pipe mit Status 0. Die Tests verifizieren die Browserergebnisse und das Beenden des Treibers.
