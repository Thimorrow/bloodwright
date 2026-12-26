# Playwright-Inventar für Blood

Python 3.8 oder neuer genügt. Das Werkzeug liest einen lokalen Playwright-Checkout und schreibt JSON auf die Standardausgabe.

```sh
python3 tools/upstream_inventory.py /pfad/zu/playwright
python3 tools/upstream_inventory.py /pfad/zu/playwright --status status.json > inventar.json
python3 tools/test_upstream_inventory.py
```

`items` enthält pro ID die Quelldatei und den Status. `counts` zählt Einträge nach Art und Status sowie Spec-Dateien nach Testsuite und Dateiendung.

- Die API umfasst Bibliothek, Test Runner, Reporter, Android und Electron. Gleiche Sprachvarianten zählen einmal. Nummerierte Überladungen bleiben getrennt. Parameter und Optionen gehören zum jeweiligen Mitglied.
- Das Werkzeug liest Befehle und Ereignisse aus dem eingerückten Playwright-Format in `packages/protocol/spec/*.yml`.
- Die erste Verzeichnisebene unter `tests/` bestimmt die Suite. Die Zählung umfasst auch Beispieldateien wie `tests/installation/fixture-scripts/*.spec.js`. Sie gibt keine Zahl ausgeführter Tests an.

Die optionale Datei `status.json` ordnet IDs aus `items` frei gewählte, nicht leere Statuswerte zu.

```json
{
  "api.method:Page.goto": "partial",
  "protocol.command:Frame.goto": "unverified"
}
```

Fehlende Angaben bleiben `unverified`. Bei unbekannten IDs bricht das Werkzeug mit einer Fehlermeldung ab. Es prüft die Implementierung in Blood nicht.

Im Projekt bedeutet `partial`, dass mindestens ein Teil der Funktion implementiert ist. Die Zuordnung wird von Hand gepflegt. `passed-with-local-fixtures` bedeutet, dass alle Fälle der Datei mit den lokalen Fixtures auf allen drei Engines bestanden haben. Bei `checked-with-upstream-exceptions` hat die Referenz mindestens einen Fall übersprungen oder als erwarteten Fehler markiert. Details stehen in [evidence/conformance.json](../evidence/conformance.json).

`failed-in-full-run` bezeichnet Dateien, die im vollständigen Lauf mindestens einen unerwarteten Fehler hatten. Sie bleiben bei `./pw gaps` offen. Der [Verlauf](../evidence/follow-up.json) dokumentiert ihre getrennte Nachprüfung. Der gespeicherte [Dateibericht](../evidence/test-files.json) enthält auch diese Fälle. Der Befehl `--all-suites` veröffentlicht weiterhin nur bei fehlerfreien Gruppen eine gemeinsame Zusammenfassung.

## Gemeinsame Abhängigkeiten

Nach `./pw install` gruppiert `./pw gaps` die offenen Dateien. `./pw gaps --json` enthält alle Dateipfade und die noch nicht in geprüften Dateien beobachteten Abhängigkeiten. Ein Kandidat verwendet nur bereits beobachtete Bezeichner. Er kann trotzdem eine neue API, eine weitere Option oder eine andere Testumgebung brauchen.

Das Werkzeug liest den TypeScript-Syntaxbaum. Es erfasst statische Imports ohne explizite Typimporte und Node-Standardmodule sowie benannte Parameter aus destrukturierten Test- und Hook-Callbacks. Es führt weder Module noch Testcode aus. Ein Eintrag zählt pro Datei einmal. Dynamische Imports, Hilfsfunktionen, selbst definierte Aliasse und transitive Abhängigkeiten können fehlen. Nur vollständige Läufe mit der passenden Umgebung liefern einen Nachweis.

## Externe Adressen in den lokalen Seitentests

Die Referenzdateien `page-event-request` und `page-request-fulfill` enthalten externe HTTP-Adressen. Für diese beiden Dateien startet der Spec-Host einen [lokalen Sperrproxy](reference-egress.mjs). Er nimmt nur Verbindungen über `127.0.0.1` an und lehnt Anfragen und HTTPS-Tunnel mit Status 403 ab. Vor dem ersten Test muss der Browser für beide Protokolle den Proxy erreichen. Die Prüfadressen liegen unter `.invalid`. Die lokalen Testserver sind direkt erreichbar.

Der Bildtest prüft den Ressourcentyp einer angeforderten Datei. Das Bild wird dabei nicht heruntergeladen. Die HAR-Antworten stammen aus dem unveränderten Testdatensatz. Der Proxy gilt nur für den Browser dieser ausgewählten Referenzdateien. Er ist keine Netzwerkisolation für beliebige TypeScript-Tests oder deren Node-Prozess.

## Alle Testdateien erfassen

Nach `./pw install --reference` listet `./pw discovery --jobs 2` die Tests in jeder Datei des festgelegten Playwright-Commits auf. Mit `--suite page` lässt sich die Suche begrenzen. Node lädt die Module einzeln. Der Prozess bekommt Leserechte für die benötigten Quellen und Pakete. Netzwerk, Schreibzugriffe, Kindprozesse und Worker bleiben gesperrt. Die Fixture-Auflösung nutzt unter anderem Typumwandlungen und Bibliotheken des Referenzstands. Ein registrierter Titel belegt keine bestandene Ausführung. Das gilt auch für Android, Electron und andere Plattformen ohne eigenen Blood-Treiber.

`./pw conformance --all-suites --workers 4 --report matrix` baut einmal, prüft den Referenzstand, erfasst die Dateien und startet anschließend die vollständigen Testgruppen. Wähle für eine Wiederholung einen neuen Berichtsnamen. Die Gruppe `--extended` bekommt bis zu drei Worker, die übrigen Gruppen laufen nacheinander mit einem weiteren Worker. Tests des Runners können selbst mehrere Prozesse starten.

| Option | Umfang | Status im Inventar |
| --- | --- | --- |
| `--extended` | Vollständige Dateien aus Page und Library auf Chromium, Firefox und WebKit | `passed-with-local-fixtures` oder `checked-with-upstream-exceptions` |
| `--runner-suite` | Ereignisse und lokale Testprojekte mit [Runner-Fixtures](reference-inline.md) | `checked-with-runner-fixtures` |
| `--cli-suite` | Terminalbefehle und Browser-Daemon mit Chromium | `checked-with-cli-fixtures` |
| `--mcp-suite` | MCP über Standardein- und -ausgabe mit dem erweiterten Testmodus für Chromium | `checked-with-mcp-fixtures` |
| `--chromium-suite` | Chromium-spezifische Sitzungen, Coverage und Leistungstraces | `checked-on-chromium` |

`.reference/matrix.json` entsteht erst nach erfolgreichen Prüfungen. Die Rohberichte mit dem Namensanfang `matrix-` bleiben bei Fehlern zur Diagnose erhalten. Der [Prüfer](suite_evidence.py) verlangt pro Titel und Projekt genau einen Versuch, identische Titelmengen für die drei Browser, mindestens einen bestandenen Fall je Datei und übereinstimmende Zahlen zwischen Erkennung, Testlauf und Zusammenfassung. Jeder Dateipfad zählt höchstens einmal. Die Zuordnung zu `partial` für API-Einträge bleibt davon unabhängig.
