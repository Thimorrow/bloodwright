# Playwright in Blood

> [!IMPORTANT]
> **Alpha** · Bloodwright ist noch in Entwicklung. Es ist weder ein fertiges Produkt noch ein vollständiger Port von Playwright.

Ein eigenständiger, noch unvollständiger Port von [Microsoft Playwright 1.66.1](https://github.com/microsoft/playwright/tree/4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd). Der Blood-Treiber startet Chromium, Firefox und WebKit, sendet native Eingaben und verwaltet Browserkontexte und Seiten. Der Blood-Runner führt einzelne Tests aus und entscheidet über Filter, Zeitlimits, Wiederholungen und Ergebnisstatus.

Der Quellcode steht unter der [Apache-2.0-Lizenz](LICENSE). Beachte auch die [Hinweise zu übernommenem Code](THIRD_PARTY.md).

## Schnellstart

[Website](https://bloodwright.thimofej.de) · [npm](https://www.npmjs.com/package/bloodwright)

Das Paket enthält die Programme für macOS und Linux mit glibc, jeweils für arm64 und x64. Du brauchst Node 24 LTS (ab 24.11.0) oder Node ab 25.9.0, jeweils mit npm. Unter [Windows x64](RELEASING.md#windows-x64) läuft Bloodwright experimentell ohne WSL. Dafür brauchst du Node x64 und das Visual C++ Redistributable.

```sh
npm install -D bloodwright
npx bloodwright install chromium
npx bloodwright test tests
```

Ersetze `tests` durch deinen Testpfad. Ohne `chromium` installiert der zweite Befehl alle drei Browser.

### Aus dem Quellcode bauen

Auf einem Mac mit Apple Silicon brauchst du [Blood 0.0.26](https://github.com/anomalyco/blood/releases/tag/v0.0.26), Node 25.9.0 mit npm, Python 3 und Git. Die [Beispieldatei](examples/guest.spec.ts) importiert `@playwright/test` wie gewohnt.

```sh
git clone https://github.com/Thimorrow/bloodwright.git
cd bloodwright
./pw install
./pw test --browser all examples/guest.spec.ts examples/import.spec.ts
./pw test --browser firefox --filter 'trägt einen Gast ein' examples/guest.spec.ts
./pw test --json --retries 1 examples/guest.spec.ts
```

Das Startskript baut Treiber, Runner und HTTP-Client im Projektordner. Es akzeptiert einzelne Dateien und ganze Verzeichnisse. `./pw test --list examples` zeigt die gefundenen Tests. `./pw test --browser all --workers 2 --reuse-browser examples` führt sie aus. Standardmäßig laufen Tests mit halb so vielen Workern wie logischen CPUs und teilen sich je Datei und Worker einen Browser. `--workers 1` führt sie nacheinander aus, `--isolate-tests` startet jeden Test in einem eigenen Prozess. Nur vertrauenswürdige Tests verwenden.

## Agents und Testsuiten

`./pw mcp chromium` stellt das Werkzeug `browser_step` über die Standardein- und -ausgabe bereit. `./pw agent` liest direkt JSON-Zeilen. Der Browser bleibt zwischen Aufrufen offen. Agenten können mehrere Aktionen und Prüfungen zusammen senden und nur Änderungen der Seite anfordern. [Protokoll und Beispiele](AGENT-PROTOCOL.md)

`./pw test --workers 2 --reuse-browser bench/workflows.spec.ts` führt sechs Tests parallel mit getrennten Browserkontexten aus. Der JS-Modulzustand bleibt innerhalb eines Workers erhalten. [Messwerte](evidence/suite.json)

Mit `./pw mcp chromium --origin http://127.0.0.1:3000` stehen für eine vertrauenswürdige lokale App 17 einzelne Werkzeuge zur Verfügung. Darunter sind `browser_navigate`, `browser_type` und `browser_snapshot`. Ergebnisse kommen direkt über die Standardausgabe zurück. Die Option beschränkt direkte Navigationsbefehle. Skripte und Weiterleitungen der Seite können andere Adressen aufrufen.

## Blood Browser als optionales Backend

Installiere `blood-browser` separat im PATH oder setze `BLOOD_BROWSER` auf den Programmpfad. Der lokale Build startet den Browser ohne Fenster über eine private CDP-Pipe. Getestet mit Blood Browser 0.1.1.

```sh
./pw test --browser blood examples/guest.spec.ts
./pw agent blood
./pw mcp blood
./pw cli open --browser=blood
```

In JavaScript kannst du `blood` aus `./client/index.js` importieren und mit `await blood.launch()` starten. Im Runner funktionieren auch `--project blood` und `use.browserName` mit dem Wert `'blood'`. Chromium bleibt Standard. `--browser all` führt weiterhin Chromium, Firefox und WebKit aus. Das Backend ist experimentell und unterstützt keine dauerhaften Profile. Eigene Startargumente sind auf die von Blood Browser unterstützten Schalter begrenzt (`--enable-features=WebMCP`, `--disable-features=WebMCP`, `--enable-features=IsolateSandboxedIframes`, `--site-per-process`, `--no-proxy-server`, `--disable-extensions`, `--enable-back-forward-cache`, `--disable-back-forward-cache`, `--window-size=<w>,<h>` im Bereich `1..16384`, `--lang=<code>`, `--user-agent=<druckbares ASCII>`, `--host-resolver-rules=MAP <*.test|*.example> 127.0.0.1` und `--page-memory-mb=<768..1536>`); unbekannte Schalter sowie `--user-data-dir` und `--remote-debugging-pipe` werden abgelehnt. `browser.version()` liefert die CDP-Kompatibilitätsversion. Die installierte Version zeigt `blood-browser version`.

## Neu einrichten

Geprüft mit Blood 0.0.24, Node 25.9.0 und Python 3 auf macOS mit Apple Silicon. Der Code nutzt POSIX-Pipes. Die [Linux-CI](.github/workflows/ci.yml) prüft Chromium auf x86-64. `./pw install` installiert die Vergleichspakete im Ordner `bench` und die passenden Browser im lokalen Verzeichnis `.reference/browsers`. Alternativ können die ausführbaren Browserpfade über `CHROMIUM`, `FIREFOX` und `WEBKIT` gesetzt werden. Für Firefox und WebKit sind die Builds von Playwright erforderlich.

```sh
./pw install
./pw build
./pw verify
./pw conformance
```

- `verify` führt die Tests für den Treiber, Runner, HTTP-Client, API-Liste und TypeScript-Bindung aus. Es prüft die TypeScript-Typen, das Verhalten bei absichtlichen Fehlern und Wiederholungen sowie dieselben Tests mit Blood und Microsoft Playwright. Das [Importbeispiel](examples/import.spec.ts) prüft Datei-Uploads, getrennte Cookies und einen zweiten Versuch nach einem Serverfehler über einen lokalen HTTP-Server.
- `conformance` holt bei Bedarf den öffentlichen Referenzstand, prüft die Commit-ID und führt die vollständigen Dateien `locator-list.spec.ts`, `locator-evaluate.spec.ts` und `locator-click.spec.ts` aus. Die Dateien bleiben unverändert. Der lokale Test-Host stellt die Fixtures für `./pageTest` und einen lokalen Asset-Server. Er verwendet nicht die vollständige Microsoft-Testumgebung.
- `./pw install --reference` installiert zusätzlich die Hilfspakete für das Einlesen der Originaltests. `./pw discovery --jobs 2` erfasst alle 549 Dateien. Dafür werden Module in eigenen Node-Prozessen geladen. Testkörper werden dabei nicht ausgeführt.
- `./pw conformance --extended` umfasst alle 136 Dateien aus `tests/page` und 54 Dateien aus `tests/library`. Das sind 3.523 Fälle pro Browser. `--browser firefox` wählt eine einzelne Engine. Die [Ergebnisse](evidence/conformance.json) weisen Auslassungen und erwartete Fehler separat aus.
- `./pw conformance --all-suites --workers 4 --report matrix` prüft zusätzlich Runner, CLI, MCP und Chromium-spezifische Funktionen. [Der Bericht pro Datei](evidence/test-files.json) trennt erfasste und ausgeführte Tests. Die [Anleitung](tools/upstream_inventory.md) beschreibt die fünf Gruppen und ihre Grenzen.
- `./pw cli --help` zeigt die [Terminalbefehle](client/cli/README.md) für wiederverwendbare Sitzungen. `./pw codegen --help` beschreibt die Aufzeichnung im Browser ohne Fenster. `--http-credentials` schreibt Zugangsdaten in den erzeugten Code. Nur Testdaten verwenden.
- WebKit braucht auf macOS für WebP den Encoder `cwebp` aus `brew install webp`. Für die anderen Browser und Bildformate genügt die Standardinstallation.
- Der [Prüfverlauf](evidence/follow-up.json) zeigt sechs unerwartete Ergebnisse in vier Dateien des großen Laufs. Alle vier bestanden bei der Nachprüfung und bleiben bis zum erfolgreichen Gesamtlauf im Inventar offen.
- `./pw gaps` gruppiert offene Testdateien nach Imports und Fixtures. `--json` liefert die vollständige Liste. Diese statische Analyse führt keine Tests aus.
- `./pw probe` plant offene Library-, MCP- und Runner-Dateien. `--run` startet die [gezielte Prüfung](tools/parity.md#offene-dateien-prüfen).
- `./pw inventory > inventory.json` erstellt eine lesbare Liste der vorgemerkten Funktionen, Protokollnachrichten und Specs. [Statusdatei](tools/status.json) und [Zählweise](tools/upstream_inventory.md) erklären die Grenzen.
- `./run.sh` startet die reine Blood-Demo mit Chromium. `./run.sh fast` nutzt eine schnellere Bildausgabe. `SCREENSHOT=example.png ./run.sh` speichert den Zustand nach der Prüfung.

## Wo welcher Code läuft

| Bereich | Implementierung |
| --- | --- |
| Browserprozesse und Protokolle | [Blood-Pipes und Chromium](browser.blood), [Firefox Juggler und WebKit Inspector](engines.blood) |
| Isolation | [Kontexte und Tabs](contexts.blood), mehrere Seiten pro Prozess, isolierter Website-Speicher, [Offline-Modus](offline.blood), [Sprache, Zeitzone und User-Agent](emulation.blood) |
| Eingaben und Locators | [Aktionen](actions.blood), [Tastatur](keyboard.blood), [Touch](touch.blood), [Selektoren](selectors.blood). JavaScript im Tab liest das DOM und prüft das Ziel vor dem Klick. |
| Netzwerk | [Anfragen und Eingriffe](network.blood) in allen drei Browsern, [Downloads](downloads.blood), [WebSockets](websockets.blood), [Antworten](client/network.js) und [Routen](client/routes.js) |
| Testausführung | [Nativer Runner](runner/README.md), eigenes JSON-Berichtsformat, optional mit Browserwiederverwendung |
| TypeScript | [Client](client/README.md) mit Deklarationen und [Test-Host](client/spec-worker.mjs). Node lädt die Testdateien, Hooks und Callbacks. Die Modulauflösung wird nur im Kindprozess umgeleitet. |
| Kontrolle | Microsoft Playwright wird zum Beschaffen der Browser und zum Vergleich verwendet. Die native Demo benötigt nur Blood und Chromium. |

## Stand und Grenzen

Die lokale Prüfung deckt einen Ausschnitt der API ab. Die Statusdatei kennzeichnet Funktionen als `partial`, wenn es einen passenden Einstieg gibt. Das ist keine Aussage darüber, dass alle Optionen, Ereignisse und Fehlerfälle kompatibel sind. Die dokumentierten Methoden umfassen mehrere Sprachvarianten und nummerierte Überladungen.

[PORT.md](PORT.md) enthält den Prüfstand und die noch offenen Bereiche. Der Port ist kein vollständiger Ersatz für Playwright. Insbesondere fehlen die vollständige Ereignisverarbeitung, ein Großteil der Geräteemulation, die vollständige Trace-Unterstützung und die Oberflächen von Playwright.

## Laufzeit messen

```sh
./run.sh bench
./run.sh in-place
./run.sh series
```

Die ersten beiden Befehle messen den [Formulartest](bench/fixture.html) mit und ohne Navigation. `series` misst je zehn Einträge im selben Tab. Die Messung speichert die Rohdaten neu. [Details zum Versuchsaufbau](bench/README.md).

Der Referenzcode von Microsoft unterliegt der [Apache-Lizenz](tools/PLAYWRIGHT-LICENSE). Die zugehörigen [Hinweise](tools/PLAYWRIGHT-NOTICE) liegen bei. Browser, Microsoft-Checkout, lokale Profile und installierte npm-Pakete gehören nicht zum Quellarchiv.

## Mitmachen

Mit `./pw check` prüfst du alle drei Blood-Pakete inklusive Lint, ohne Browser herunterzuladen. Die [Anleitung für Beiträge](CONTRIBUTING.md) erklärt die Einrichtung, gezielte Tests und die CI für Forks. Melde Sicherheitsprobleme bitte [vertraulich](SECURITY.md).
