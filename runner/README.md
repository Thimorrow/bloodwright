# Test-Runner in Blood

Aus dem Projektordner startet `./pw test --browser all examples/guest.spec.ts` zwei Tests in drei Browsern. Der [Runner](main.blood) plant jeden Test und jeden Versuch separat. Er sammelt die Titel über [den Node-Host](../client/spec-host.mjs), wählt passende Tests aus und ordnet die Ergebnisse den Titeln und Browsern zu. Der Host lädt die Datei bei der Erkennung und bei jedem Versuch. Die Definitionen einer Datei müssen deshalb bei jedem Laden dieselben Titel ergeben. Code auf Modulebene läuft mehrfach.

Die Testdatei importiert `test` und `expect` aus `@playwright/test`. Nur im Host-Prozess verweist dieser Import auf die lokale Teilimplementierung. TypeScript wird durch Node ausgeführt. Nur Syntax, die Node direkt entfernen kann, wird unterstützt. Es gibt keinen TS-Compiler im Runner. Die Beispielkonfiguration für die statische Prüfung steht in [examples/tsconfig.json](../examples/tsconfig.json).

## Optionen

- `--browser chromium|firefox|webkit|all` wählt die Browser für JS und TS. Standard ist Chromium.
- `--timeout MS` begrenzt den gesamten Prozess jedes Versuchs inklusive Browserstart. Standard sind 30 000 ms, mit 0 entfällt das Limit. Die Erkennung hat ein separates Limit von 30 Sekunden.
- `--retries N` erlaubt nach einem Fehler oder einer Zeitüberschreitung bis zu N weitere Versuche.
- `--filter TEXT` wählt Tests aus, deren Pfad oder Titel den Text enthält. Groß- und Kleinschreibung zählen.
- `--fail-on-flaky-tests` wertet einen erst bei Wiederholung bestandenen Test als Fehler für den Rückgabecode.
- `--json` schreibt den Bericht nach stdout. Die Zusammenfassung erscheint auf stderr.

`stats` enthält direkt bestandene (`expected`), endgültig fehlgeschlagene (`unexpected`) und erst später bestandene Tests (`flaky`). `specs[].attempts` enthält die Nummer ab 0, den Status, die Dauer in Millisekunden, den Exit-Code und bei vorhandener Ausgabe die Streams des Versuchs. Die JSON-Struktur ist projektspezifisch.

Der Runner endet mit 0 bei Erfolg, 1 bei einem Fehler oder einer leeren Auswahl und 2 bei ungültigen Optionen. Die Tests laufen seriell. Jeder JS/TS-Versuch hat zurzeit einen eigenen Browser. Über den Client kann ein Test mehrere Kontexte und Seiten im selben Browser anlegen.

## Reine Programme

Andere ausführbare Dateien startet der Runner ohne Argumente. Dafür genügt Blood 0.0.23 und es ist kein Node erforderlich.

```sh
cd runner
blood check && blood test && blood lint
blood build --release
./runner --json /usr/bin/true
```
