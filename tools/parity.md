# Lokaler Paritätslauf

Die Grundlage sind der saubere Playwright-Checkout `4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd`, die bereits installierten Pakete von Playwright 1.66.1 im Benchmark-Verzeichnis und die zugehörigen lokalen Browser. Das Verfahren braucht weder einen Download noch eine Anmeldung. Bei fehlenden Voraussetzungen abbrechen. Die folgenden Befehle setzen den vorhandenen Checkout voraus.

## Inventar und Ausführung

```sh
. ./tools/engines.sh
./pw build
run=$(mktemp -d "$PWD/.reference/parity-XXXXXXXX")
python3 tools/upstream_inventory.py .reference/playwright --status tools/status.json > "$run/inventory.json"
python3 tools/suite_discovery.py --jobs 3 --titles < "$run/inventory.json" > "$run/catalog.json"
python3 tools/parity_matrix.py --catalog "$run/catalog.json" --suite dom --out "$run/dom"
python3 tools/parity_matrix.py --catalog "$run/catalog.json" --suite events --out "$run/events"
```

Die Testsuche lädt Definitionen mit eingeschränkten Node-Rechten. Sie führt keine Testkörper aus. Der vollständige Katalog enthält je Fall eine stabile ID aus Dateipfad und Titelpfad. Die Matrix erhält zusätzlich die Playwright-ID für das jeweilige Projekt. Dateien mit auffälligen Namen oder Inhalten bleiben zurückgestellt. Die Suche nach Stichwörtern kann Fehlalarme liefern und niemals eine Ausführung freigeben. Nur die geprüften Dateien in `parity_matrix.py` werden gestartet. Neue Fälle erfordern die Prüfung der vollständigen Datei, der Fixtures, ihrer Kindprozesse und der geladenen Inhalte.

Die DOM-Gruppe enthält zehn Dateien mit 231 Fällen pro Browser. Die 20 Dateien für Ereignisse laufen einmal unter dem Projektnamen Chromium und benötigen keinen Browser. Playwright Test arbeitet mit bytegleichen Kopien, eigenen Standard-Fixtures und dem lokalen Testserver. Bei der zusätzlichen Chromium-Instanz des Inspectors verhindert der Start-Hook eine Abschaltung der Sandbox. Bloodwright verwendet den nativen Runner und die Projektadapter für die Originaldateien. Teile der Generator-Tests prüfen die gemeinsam verwendeten Playwright-Helfer direkt. Ihr Bestehen ist kein Beleg für eine unabhängige Implementierung dieser Helfer.

Die weiteren geprüften Gruppen sind `actions` (39 Fälle), `unload` (12), `assertions` (148), `handles` (101) und `elements` (191) pro Browser. Der Referenzlauf nutzt für alle drei Desktop-Browser dieselben Original-Helfer und bei Bedarf die zum Projekt gehörenden Originalbilder. Die Testdateien bleiben unverändert.

```sh
for group in actions unload assertions handles elements; do
  python3 tools/parity_matrix.py --catalog "$run/catalog.json" --suite "$group" --out "$run/$group" || break
done
```

Die Einstufung in `parity_scope.py` dient der Planung. `local-candidate` benötigt noch einen eigenen Vergleich, `adapter` zusätzliche Testumgebung und `upstream-only` würde direkt die Referenzimplementierung prüfen. `excluded` bleibt zurückgestellt. Keine dieser Kategorien startet Tests oder zählt als Skip.

## Wiederholung

```sh
python3 tools/parity_matrix.py --catalog "$run/catalog.json" --browser firefox --shard 7/10 --out "$run/small"
python3 tools/parity_matrix.py --catalog "$run/catalog.json" --browser firefox --shard 7/10 --reuse-reference "$run/small" --out "$run/recheck"
```

Shards verteilen vollständige, nach relativem Pfad sortierte Dateien zyklisch. In jeder Runde zuerst den passenden Shard und nach der Korrektur alle freigegebenen Gruppen vollständig prüfen. Der Referenzcache gilt für dieselbe Auswahl, Umgebung, Version und Workerzahl. Nur vollständige erfolgreiche Referenzberichte mit übereinstimmenden Fällen werden wiederverwendet. Für einen frischen Vergleich `--reuse-reference` weglassen. Jeder Lauf benötigt ein neues Zielverzeichnis. Fehlende Ergebnisse, unterschiedliche Status, Infrastrukturfehler und Referenzfehler bleiben von übereinstimmenden Passes, Skips und erwarteten Fehlern getrennt. Nur bei beiden Runnern erfolgreiche Fälle gelten als gemeinsame Passes.

## Zeit und Speicher

```sh
python3 tools/parity_bench.py --catalog "$run/catalog.json" --pairs 4 --out "$run/bench"
```

Nur nach bestandenem Vergleich der betreffenden Fälle und ohne gleichzeitigen Testlauf messen. Der Benchmark startet beide vorkompilierten Projekt-CLIs direkt über Node. Er enthält weder den Blood-Build des Shell-Wrappers noch die Vorbereitung der Testkopien. Die fünf unveränderten Dateien verwenden dieselbe Projektkonfiguration, dieselben lokalen Server-Fixtures, Chromium 1260, einen Worker und keine Wiederholungen bei Fehlern. Jeder einzelne Lauf muss alle 38 Test-IDs in derselben Reihenfolge bestehen. Pro Paar wechseln die Runner ihre Startreihenfolge. Der erste Lauf verwendet neue lokale Compiler- und Transformationscaches, der zweite dieselben Caches. Browser und Runner starten jedes Mal neu. Betriebssystem-Caches bleiben unberührt.

Die Messung erfasst die Dauer des gesamten CLI-Prozesses sowie den höchsten beobachteten Summenwert des RSS seines Prozessbaums. Zwischen zwei Abfragen von `ps` liegen 50 ms zuzüglich Abfragezeit. Gemeinsame Speicherseiten können mehrfach zählen, kurze Spitzen fehlen. Dieser Vergleich erlaubt keine Aussage über den Speicher einer einzelnen Sprache oder die Laufzeit anderer Suites.

## Reporter

Die Reporter verwenden einen eigenen Vergleich mit der originalen Fixture
`playwright-test-fixtures.ts` und dem lokalen offiziellen CLI. Jede Datei ist
ein fester Shard mit einem äußeren Worker im Projekt Chromium. Innere Projekte
laufen wie in der Referenz mit zwei Workern, sofern die Spec nichts anderes
vorgibt. Die negativen inneren Tests gehören zur Prüfung des Reporters.
Ausschlaggebend ist der Status des äußeren Tests.

Die vorhandenen Pakete in `tools/reference-deps` und ein lokaler Modulordner
mit `mime`, `ws` und `debug` werden benötigt. Die letzten drei Imports stammen
aus der ungenutzten Server-Fixture. Die Vergleichsgruppe fordert sie nicht an.
Der folgende Aufruf setzt den Modulordner in `REPORT_DEPS` voraus.

```sh
python3 tools/parity_reporters.py --suite dot --deps "$REPORT_DEPS" \
  --catalog "$run/catalog.json" --out "$run/dot"
python3 tools/parity_reporters.py --suite dot --deps "$REPORT_DEPS" \
  --catalog "$run/catalog.json" --reuse-reference "$run/dot" --out "$run/dot-2"
```

Weitere Dateigruppen sind `line`, `list`, `junit`, `base`, `custom`, `failures`,
`fixtures`, `fixture-errors` und `golden`. Für `golden` verwendet die Referenz
den Projektnamen `playwright-test`, weil die Tests ihn in Ausgabepfaden erwarten.
Ein Unterschied beendet den Vergleich mit einem Fehlercode. Der Bericht
enthält auch die fehlschlagenden Fälle. Die Gruppe `failures` enthält alle acht
Fälle aus `reporter-only-failures.spec.ts`. Die Original-Fixture verwendet
`extractZip.ts` aus dem gepinnten Checkout sowie die lokal vorhandenen
Pakete `yauzl`, `get-stream` und `debug`. Der interaktive Test lässt den
nächsten Callback erst weiterlaufen, wenn der erwartete Text vorliegt.
Die Ausgabe- und Filterkontrollen für die öffentliche CLI laufen mit
`node --test tools/only-failures-test.mjs`.

## Öffentliche CLI mit den Runner-Specs prüfen

`tools/public_runner.py` führt unveränderte Dateien aus `tests/playwright-test` aus. Das offizielle Playwright steuert den Lauf. Jeder innere Testlauf startet dagegen unsere öffentliche CLI statt des Inline-Adapters. Der Modulordner ist derselbe wie bei den Reportern.

```sh
python3 tools/public_runner.py --deps "$REPORT_DEPS" --workers 3 --out "$run/shard.json" shard web-server
python3 tools/public_runner.py --deps "$REPORT_DEPS" --cli reference --out "$run/check.json" shard
```

`--cli reference` prüft die Testumgebung mit dem offiziellen CLI. Schlägt ein Fall auch dort fehl, liegt es an der Umgebung. `--grep` wählt Titel aus und `--keep` behält das Arbeitsverzeichnis mit den Ausgaben. Die JSON-Datei enthält je Fall Ergebnis, Dauer und Fehler. Offene Fälle bleiben als fehlgeschlagen sichtbar.

## Offene Dateien prüfen

Nach `./pw install --reference` zeigt `./pw probe` die offenen Kandidaten mit bekannten Imports und Fixtures aus Library, MCP und Playwright Test. Die Auswahl ist eine statische Heuristik. Nur vertrauenswürdige Specs mit `--run` ausführen. Der Befehl überprüft die gewählten Dateien gegen den Referenzcommit, baut einmal und startet je Datei und Browser einen eigenen Runner mit einem Worker.

```sh
./pw probe --shard 1/5
./pw probe --run --jobs 2 --seconds 180
./pw probe --run --browser all library/slowmo.spec.ts
./pw probe --run --blocker .reference/probe-EXAMPLE.json 1
```

Standardmäßig läuft Chromium. `--browser all` ergänzt für Library Firefox und WebKit. Für parallele Maschinen in getrennten Checkouts die Teile 1/5 bis 5/5 verwenden. Die Aufteilung gewichtet Dateien nach der bekannten Fallzahl. Lokal laufen mit `--jobs` eine bis fünf Dateien oder Browser gleichzeitig. Bei zeitkritischen Fehlern einzeln gegenprüfen. Das Zeitlimit gilt pro Datei und Browser, standardmäßig 120 Sekunden.

Der erste ausgegebene Berichtspfad unter `.reference/` enthält nach jedem Ergebnis den Zwischenstand. `complete` bedeutet, dass alle geplanten Läufe erfasst sind. Jeder Lauf hat den Status `passed`, `failed` oder `incomplete`. Abbrüche, fehlende Fälle und ausschließlich übersprungene Tests bleiben offen. Bei Fehlern oder unvollständigen Ergebnissen endet der Befehl mit Exitcode 1. Die Liste `blockers` gruppiert ähnliche Meldungen nach Anzahl betroffener Dateien. Mit `--blocker` und der angezeigten Nummer ab 1 lassen sich die noch offenen Kandidaten einer Gruppe auf den betroffenen Browsern erneut prüfen. Eine explizite Auswahl mit `--browser` überschreibt diese Zuordnung. Gleiche Meldungen können verschiedene Ursachen haben. Die Ergebnisse ändern weder das Inventar noch die offizielle Testmatrix.

### MCP-Testumgebung

Der Adapter in `tools/reference-mcp.mjs` verwendet standardmäßig pro Client einen eigenen Blood-Prozess. Er unterstützt ausgewählte Einstellungen für Browserkontext, Medien, Snapshots, Zeitlimits und Fähigkeiten. Die Einstellungen stammen aus einem Konfigurationsobjekt oder einer JSON-Datei, aus den explizit übergebenen MCP-Umgebungsvariablen und aus den CLI-Argumenten. Nicht unterstützte Optionen führen zu einem Fehler. Konfigurationsdateien und gespeicherter Testzustand müssen im Ausgabeverzeichnis des Tests liegen.

Mit `pdf` speichert Chromium ein PDF im Testverzeichnis. `--timeout-navigation` begrenzt die Navigation in Chromium. `saveSession` legt für lokale Testdaten ein eigenes Verzeichnis mit `session.md` an. Das Protokoll kann Seiteninhalte und URLs enthalten. Verwende dafür ausschließlich synthetische Testdaten.

Die Fähigkeit `storage` aktiviert Cookies, Local Storage und Session Storage für Testdaten. Mit `browser_tabs` lassen sich Tabs auflisten, anlegen und auswählen. Ein Name unter `isolatedContext` trennt den Browserkontext vom Standardkontext. Derselbe Name verwendet innerhalb des Clients denselben Kontext. Der öffentliche Befehl `./pw mcp chromium --origin URL` behält seinen bisherigen Werkzeugumfang.

#### Lokale MCP- und CLI-Fixtures

Die geprüften Chromium-Fixtures verwenden für gebundene Browser, Debugger, Aufzeichnung, Video, Tracing, Profile und Seiteninitialisierung den Blood-TypeScript-Client direkt. Ein gebundener Browser bleibt im Besitz seines Erzeugers. Die Aufzeichnung erfasst Navigation, Klicks und Texteingaben der beteiligten Clients im selben Kontext. Die Trace-Dateien stammen aus dem nativen Archiv. Die separate Stack-Tabelle bleibt leer. Die CLI-Debug-Fixture startet den Blood-Runner für die lokalen TypeScript-Tests und steuert den Debugger über einen privaten Socket.

`reference-mcp-init.mjs` liest deklarative Aufrufe mit literalen Werten und Fehler aus der Syntax des Hooks. Die Crash-Fixture erlaubt ausschließlich den gleichzeitigen Aufruf von Navigation und Warten auf das Crash-Ereignis, optional auf einer neuen Seite. Beide Parser führen keinen übergebenen Node-Code aus. Die HTTP-Fixture unterstützt gemeinsame lokale Chromium-Verbindungen und an die Lebensdauer des Clients gebundene Routen mit direktem Antworttext. Ihre Tests verwenden Loopback, auch bei einer Wildcard als Host.

Für `config.spec.ts` benötigt die Prüfung von `chrome://version` den vollständigen Chromium-Build. Die Browserauswahl in derselben Datei benötigt zusätzlich Firefox. Beispiel für Linux x86_64 nach `./pw install --reference` mit dem unveränderten Referenzcheckout und `./pw build`:

```sh
. ./tools/engines.sh
node bench/node_modules/playwright-core/cli.js install chromium
BLOOD_MCP_DRIVER="$PWD/form-test" node --test tools/reference-mcp-{config,http,local}-test.mjs
for file in devtools library mcp-server-bind remote-endpoint crash init-page config cli-test http recorder tracing video; do
  (
    if [ "$file" = config ]; then export CHROMIUM="$PW_BROWSER_DIR/chromium-1260/chrome-linux64/chrome"; fi
    python3 tools/conformance.py --browser chromium --workers 1 --timeout 46000 --report "local-$file" "mcp/$file.spec.ts"
  )
done
```

For the installed Chrome channel on macOS, set both `CHROMIUM="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"` and `BLOOD_REFERENCE_CHANNEL=chrome` before running the MCP config or video specs. On Linux, use the installed Chrome executable and set `CHROME_PATH` when it is outside /opt/google/chrome. The fixture checks the executable path and uses disposable storage. The config response describes requested launch settings. The Blood driver always retains its sandbox.
