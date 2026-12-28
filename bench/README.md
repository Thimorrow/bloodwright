# Geschwindigkeitsvergleich

## TypeScript-Runner ohne Browser

Der [Runner-Vergleich](runner.py) führt dieselbe TypeScript-Datei mit 32 Warenkorbtests aus. Jeder Test prüft Preise und die Isolation seines Warenkorbs. Die Worker-Fixture protokolliert die Reihenfolge, die Summen, den Worker und die Versuchszahl. Für jede Messung startet der Prozess neu. Ein kalter Lauf beginnt mit einem leeren privaten Cache für die Kompilierung und Transformation. Der warme Lauf verwendet diesen Cache erneut. Der Dateicache des Betriebssystems bleibt aktiv.

Je Zustand gab es 20 Paare, jeweils mit einem Worker, ohne Wiederholungen und mit wechselnder Startreihenfolge. Alle 80 Aufrufe lieferten dieselben Werte und je 32 bestandene Tests. Gemessen wurde vom Prozessstart bis zum Ende einschließlich Testsuche, Ausführung und JSON-Ausgabe. Die Zeiten geben den Median und das 95. Perzentil nach der Nearest-Rank-Methode an. Der Speicherwert ist die größte beobachtete Summe des RSS der Prozessfamilie bei Abfragen etwa alle 5 ms. Geteilte Speicherseiten können mehrfach zählen.

| Cache | Runner | Zeit p50 / p95 in ms | Speicher p50 / p95 in MiB |
| --- | --- | ---: | ---: |
| Leer | Blood mit gemeinsamem Worker | 718 / 1.149 | 86 / 88 |
| Leer | Playwright 1.66.1 | 2.643 / 3.551 | 360 / 363 |
| Warm | Blood mit gemeinsamem Worker | 523 / 821 | 63 / 64 |
| Warm | Playwright 1.66.1 | 2.258 / 3.113 | 348 / 351 |

Die [Rohdaten](../evidence/runner.json) stammen vom 26.12.2026 auf einem Mac mit Apple Silicon, zehn logischen CPUs und Node 25.9.0. Mehrere Testreihen liefen parallel. Die Ein-Minuten-Systemlast lag während der Messungen zwischen 38 und 50. Die Zahlen beschreiben den Aufwand der Runner für diese Datei. Sie erlauben keine Aussage zur Geschwindigkeit von Browseraktionen.

Aus dem Projektordner lassen sich die Werte prüfen und auf macOS nach `./pw install` und `./pw build` neu messen.

```sh
python3 bench/runner.py --check evidence/runner.json
python3 bench/runner.py --pairs 20 --out .reference/runner-data.json
```

## Browser mit lokalem Formular

Gemessen wird ein lokales Formular mit Chromium Headless Shell 161.0.8219.4 auf macOS mit Apple Silicon. Der Code des Formulars verzögert die Begrüßung jedes Gastes per `setTimeout` um 30 ms. UI-Eingaben, der Inhalt des Ergebnisses und der Zeitablauf sind Teil der Aufgabe.

## Zehn Einträge im selben Tab

`./run.sh series` vergleicht den vorkompilierten [Blood-Treiber](../series.blood), einen [TypeScript-Treiber direkt am Chrome DevTools Protocol](direct.ts) und [Playwright Core 1.66.1](series.mjs). Alle drei erhalten die beiden zusätzlichen Chromium-Optionen für schnelle Frames. Der TypeScript-Treiber verwendet dieselbe DOM-Prüfung aus Blood, entsprechende Protokollaufrufe und denselben Beobachter für Ergebnisfolgen. Der Vergleich mit ihm ist aussagekräftiger für den Einfluss der Laufzeit als der Vergleich mit der umfangreicheren Playwright-Bibliothek.

Die [Rohdaten](series.json) enthalten Zeiten in Millisekunden pro zehn Einträge. Für jede Variante wird jede der sechs möglichen Startreihenfolgen einmal verwendet. Jeder neue Prozess führt zuerst zehn Eingaben zum Aufwärmen aus. Dann werden fünf Serien zu zehn Einträgen gemessen. Pro Feld ergeben sich 30 Serien und 300 geprüfte Ergebnisse. Browserstart und Navigation vor dem Aufwärmen werden nicht mitgemessen. Die aktive Seite wird innerhalb des Prozesses wiederverwendet.

| Messung | Bedeutung |
| --- | --- |
| serial | Auf jede der zehn Antworten warten, bevor die nächste Eingabe beginnt. |
| pipeline | Der Beobachter startet vor der ersten Eingabe. Eingabe und Klick folgen je Gast in Reihenfolge, die Wartezeiten dürfen sich überlappen. Jede Antwort muss in der richtigen Reihenfolge sichtbar im DOM ankommen. |
| instant | Separate temporäre Kopie ohne künstliche Verzögerung, um den Aufwand von Eingaben und Prüfungen zu messen. Die Referenzdatei bleibt unverändert. |
| virtual | Chromium pausiert die virtuelle Uhr. Nach jedem Klick rückt die simulierte Zeit um 50 ms vor. Die angegebene Messdauer ist die reale Laufzeit dieses simulierten Tests. |

Lokale Mediane in Millisekunden pro zehn Einträge am 25.12.2026.

| Variante | Blood | Direktes TypeScript | Playwright 1.66.1 |
| --- | ---: | ---: | ---: |
| serial | 327,62 | 330,21 | 384,78 |
| pipeline | 40,87 | 44,14 | 83,36 |
| instant | 10,06 | 15,36 | 57,19 |
| virtual | 11,24 | 14,26 | 53,38 |

Die Umstellung der Reihenfolge von seriell auf überlappend hat bei unabhängigen Vorgängen den größten Einfluss. Der kleinere Abstand zwischen Blood und direktem TypeScript umfasst weiterhin verschiedene Laufzeitbibliotheken und Implementierungen. Die Messung isoliert keinen allgemeinen Sprachvorteil.

Für den Vergleich mit realen Nutzern sind die ersten beiden Varianten relevant. Überlappung geht nur, wenn der nächste Schritt nicht von der vorherigen Antwort abhängt. Bei einer Anmeldung kann man beispielsweise erst nach Erfolg den geschützten Bereich öffnen. Die verkürzte Gesamtzeit einer Serie sagt nichts über die Latenz der einzelnen Serverantwort aus.

Die virtuelle Uhr ist experimentell und nur für lokale Chromium-Tests gedacht. Ein erster Versuch mit 31 ms virtuellem Fortschritt verfehlte sporadisch die Antwort. Die Messung verwendet 50 ms für alle drei Treiber und wartet auf Chromiums Bestätigung über den Ablauf des Zeitbudgets. Im pausierten Modus werden unerfüllte Bedingungen unmittelbar gemeldet. Vor weiteren Navigationen eine neue Browserinstanz starten.

## Vorherige Einzelmessungen

- [Erste Messung](baseline.json) vor der Optimierung mit je 40 Wiederholungen im offenen Tab.
- [Mit Navigation](results.json) und [ohne Navigation](in-place.json) nach Überlappung von Hover und Stabilitätsprüfung. Je sechs Prozesse mit einem Aufwärmdurchlauf und zehn Messungen. Ohne Navigation wechselt der eingegebene Name, damit ein früherer Erfolg nicht versehentlich zählt.
- `./run.sh bench` und `./run.sh in-place` aktualisieren diese beiden Dateien. Der zusätzliche Kaltstarttest misst bei zwölf Aufrufen vom Prozessstart bis zum Ende einschließlich Aufräumen. Das Blood-Programm ist vorkompiliert.

Der Modus `BLOOD_FAST_FRAMES=1` verwendet `--disable-frame-rate-limit` und `--run-all-compositor-stages-before-draw`. Das kann CPU-Last und Animationsverhalten verändern. Die Zeitwerte sind lokale Messungen auf einer kleinen Seite. Sie sind keine allgemeine Leistungszusage für andere Anwendungen, Browser oder Geräte.

## Navigation in einem warmen Tab

Nach `./pw build` lässt sich [navigation.mjs](navigation.mjs) mit einem lokalen HTTP-Server ausführen. Die Option `--root` lädt den Client und das kompilierte Programm einer zweiten vertrauenswürdigen Quellkopie. `--upstream` verwendet Playwright aus den installierten Benchmark-Abhängigkeiten. Alle Varianten nehmen denselben Browser aus der Umgebung.

```sh
. ./tools/engines.sh
node bench/navigation.mjs --browser chromium --samples 15
node bench/navigation.mjs --browser chromium --samples 15 --root /pfad/zur/vergleichskopie
node bench/navigation.mjs --browser chromium --samples 15 --upstream
```

Der JSON-Bericht trennt Browserstart und erste Seite von den warmen Aktionen. Pro Aktion gehen vier Aufwärmrunden der Messung voraus. Auf eine direkte Navigation folgen eine Weiterleitung, ein Dokument mit Iframe, `setContent()` und eine Navigation mit 20 gleichzeitigen `waitForNavigation()`-Aufrufen. Die letzte Messung beschreibt eine einzige Navigation. Die Zahl der Wartenden ist keine Zahl ausgeführter Seitenwechsel.

Jede Runde prüft Titel und Frames sowie bei Navigationen auch Adresse, Status und Zuordnung der Antworten. Diese Kontrollen liegen außerhalb des Zeitfensters. Bei einem Fehler gibt es keinen Ergebnisbericht. Die Obergrenze beträgt 50 Stichproben pro Aktion und 180 Sekunden pro Lauf. Für einen Vergleich die Reihenfolge der Varianten abwechseln und Median und 95. Perzentil je Browser getrennt auswerten.

### Gleichzeitige Netzwerkanfragen

Mit `node bench/navigation.mjs --browser chromium --events --samples 5` misst derselbe Aufbau die Zeit von der Freigabe am lokalen Server bis zum letzten `requestfinished` bei 32 gleichzeitigen Fetch-Aufrufen. Der Tab startet die Anfragen selbst. Während der Messung fordert der Test keine weiteren Aktionen vom Browser an. Jede Anfrage muss genau einmal in der Reihenfolge `request`, `response`, `requestfinished` eintreffen und in allen drei Ereignissen dieselbe Objektidentität behalten. Auch hier lassen sich die Varianten mit `--root` und `--upstream` wechseln.

### Chromium extension conformance on Linux x86_64

After `./pw install`, `./pw inventory` and `./pw build`, install the full browser alongside the shell. Build the pinned extension as the test subject with the versions from the upstream lockfile. The library suite uses its own small unpacked extensions and does not require the Vite build.

```sh
. ./tools/engines.sh
node bench/node_modules/playwright-core/cli.js install chromium
export CHROMIUM="$PW_BROWSER_DIR/chromium-1260/chrome-linux64/chrome"
node --test client/test/extensions.test.js
python3 tools/conformance.py --browser chromium --workers 1 --timeout 46000 --report mv3 library/chromium/extensions

npm install --prefix .reference --ignore-scripts --no-audit --no-fund \
  vite@8.1.6 @vitejs/plugin-react@6.0.3 vite-plugin-static-copy@3.4.0 react@19.2.7 react-dom@19.2.7
(cd .reference/playwright/packages/extension && ../../../node_modules/.bin/vite build --app)
python3 tools/conformance.py --browser chromium --workers 1 --timeout 46000 --report extension-protocol extension/protocol
```

The extension harness uses disposable profiles and the local test server. The MCP fixture uses the test extension's own consent flow or the disposable credential supplied by the test. Its commands are limited to tabs announced on the fixture connection. A new call after disconnect goes through a fresh extension handshake. The CLI relay and external profiles remain unsupported. Do not start the upstream Chrome stub to launch a browser, as it disables the sandbox.
