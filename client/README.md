# Playwright-Client für Blood

Der Client setzt Node ab 22.18 und den kompilierten Blood-Treiber voraus. Getestet wurde mit Node 25.9.0. Er verwendet nur Node-Standardmodule. Die Typen stehen in [index.d.ts](index.d.ts) und [test.d.ts](test.d.ts). Die Browser-Builds kommen aus Playwright 1.66.1.

Aus dem Projektordner nach `./pw build` mit gesetztem Browserpfad oder lokaler Installation über `./pw install` aufrufen.

```js
import { chromium } from './client/index.js';

const browser = await chromium.launch();
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.setContent('<button data-testid="go">Los</button>');
  await page.getByRole('button', { name: 'Los' }).click();
  await page.screenshot({ path: 'seite.png' });
  await context.close();
} finally {
  await browser.close();
}
```

Der Treiberpfad kommt aus `driverPath`, `BLOOD_DRIVER` oder `./form-test`. Für den Browser wählt `executablePath` das Programm. Alternativ funktionieren `CHROMIUM`, `FIREFOX` und `WEBKIT`. Firefox und WebKit benötigen die Playwright-Builds mit ihren jeweiligen Protokollen. Die drei Browser verwenden getrennte Prozesse. Eine über `browser.newPage()` erstellte Seite besitzt ihren Kontext und schließt ihn beim Schließen der Seite mit.

## Grenzen

- Der Client reiht Befehle pro Browser ein. Bei der lokalen Schnittstelle sind Methoden und Felder nicht durchgehend kompatibel. `goto` liefert die Ziel-URL und `urlAsync()` liest die aktuelle URL. Es fehlt das übliche Response-Objekt.
- CSS, verschachtelte Locators, Text, Labels und eine Auswahl impliziter Rollen sind unterstützt. Die Berechnung zugänglicher Namen ist vereinfacht. Für Text werden literale Strings unterstützt. Regelmäßige Ausdrücke und vollständige Shadow-DOM-Suche fehlen.
- `evaluate` und die Locator-Varianten erlauben JSON-Werte und einen Parameter. JSHandles und die vollständige Serialisierung von Playwright fehlen. Nur vertrauenswürdige Testdateien ausführen.
- `route`, `unroute` und `unrouteAll` unterstützen einfache URL-Muster in Chromium. Der Callback entscheidet sich innerhalb von fünf Sekunden für `fulfill`, `abort` oder `continue`. Währenddessen sind keine weiteren Treiberbefehle möglich. Der Treiber verarbeitet Ereignisse während laufender Befehle. Es fehlt eine dauerhaft aktive Ereignisschleife für Hintergrundanfragen. HAR, WebSocket-Routing und Streaming fehlen.
- Die JS-Dateien sind eine Bindung für TypeScript und die Laufzeit für Test-Callbacks. Die Browserprotokolle, Eingabesteuerung, Prozessverwaltung und Testplanung laufen in Blood. Die DOM-Prüfungen laufen als JavaScript im Tab.

`./pw verify` prüft die Bindung mit einem simulierten Treiber und mit drei echten Browsern. Eine TS-Spec mit dem Standardimport steht in [guest.spec.ts](../examples/guest.spec.ts).
