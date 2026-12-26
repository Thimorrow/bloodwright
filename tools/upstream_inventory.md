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
