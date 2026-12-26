# TypeScript-Projekte und ESM

Der Patch baut auf Draft-PR [#1](https://github.com/Thimorrow/bloodwright/pull/1) mit Stand `fedd39f303091ef6143055cc817c0fbdb00f972e` auf. Die Inline-Fixtures und die native Projektauflistung aus diesem Stand sind Voraussetzung für den Vergleich.

Getestet unter Linux x86_64 mit Blood 0.0.23, Clang 21.1.8 und Node 25.9.0. Für die Beispiele gilt TypeScript 5.9.3. Für die vom Upstream mitgelieferten tsconfig-Dateien verwendet der Typprüfungshelfer wie der Referenzstand TypeScript 6.0.3. Kein Browser wurde installiert oder gestartet. Die Browsernamen in diesen Tests bezeichnen Fixture-Werte.

## Reproduktion

Die unveränderten Dateien stammen aus [microsoft/playwright](https://github.com/microsoft/playwright/tree/4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd) und liegen lokal unter `.reference/playwright`. Die Befehle setzen den gebauten Runner und die geprüften Quelldateien voraus.

```sh
npm ci --prefix bench --ignore-scripts
npm ci --prefix tools/reference-deps --ignore-scripts
node tools/runner-discovery-test.mjs
node tools/runner-project-test.mjs
node tools/reference-inline-test.mjs
bench/node_modules/.bin/tsc -p examples
./pw test --list --json .reference/playwright/examples/todomvc/tests
dir=.reference/playwright/tests/playwright-test
BLOOD_UPSTREAM_REFERENCE=1 ./runner/runner --list --json "$dir/esm.spec.ts" "$dir/resolver.spec.ts"
BLOOD_UPSTREAM_REFERENCE=1 ./runner/runner --json --workers 2 "$dir/esm.spec.ts" "$dir/resolver.spec.ts"
```

Die drei lokalen Prüfskripte und die Typprüfung bestanden. Der native Runner bestand 43 von 43 Tests. Eine separate Prüfung mit `./pw test -c` und benanntem Projekt listete einen Test und führte ihn erfolgreich aus. Der TodoMVC-Beispielordner lieferte 24 Tests in 24 Dateien. Diese wurden nur aufgelistet, da die Page-Fixture eine externe Website aufruft.

## Unveränderte Inline-Specs

| Datei | Gelistet | Bestanden | Fehlgeschlagen |
| --- | ---: | ---: | ---: |
| resolver.spec.ts | 34 | 34 | 0 |
| esm.spec.ts | 31 | 25 | 6 |

Die 65 Einträge stimmen nach Pfad, Browser, Titel und Reihenfolge überein. Kein Test wurde übersprungen oder erst nach Wiederholung bestanden. Der letzte Befehl endet mit Status 1. Diese Ergebnisse messen die Kombination aus Referenzadapter und Blood. Sie gelten nicht für die vollständige Playwright-CLI.

Drei Fehler betreffen die Darstellung von Quelltext und Fehlerorten bei Importen oder Assertions. Der Legacy-Test benötigt zusätzlich die nicht unterstützte Variable `PLAYWRIGHT_WAIT_FOR_SOURCE_MAPS`. Der Unterprozess-Test scheitert an `globalSetup`, der Berichtstest an der fehlenden Fixture `mergeReports`. Die sechs Titel aus `esm.spec.ts` sind

- should use source maps when importing a file throws an error
- should use source maps when importing a file throws an error in legacy mode
- should show the codeframe in errors
- should be able to use use execSync with a Node.js file inside a spec
- should exit after merge-reports
- should have source maps when throwing during nested module import
