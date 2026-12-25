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

## Ereignisse und Seitenfunktionen

`page.exposeFunction` stellt dem Tab einen Callback zur Verfügung. Dieser kann selbst `page.evaluate` aufrufen. `page.exposeBinding` übergibt zusätzlich Seite, Kontext und aufrufenden Frame. Registriere nur Funktionen, die der geladene Seiteninhalt aufrufen darf.

```js
await page.exposeFunction('sum', (a, b) => a + b);
const [message] = await Promise.all([
  page.waitForEvent('console', m => m.type() === 'log'),
  page.evaluate(async () => console.log(await window.sum(2, 3))),
]);
console.log(await message.args()[0].jsonValue()); // 5
```

`page.consoleMessages()` und `page.pageErrors()` zeigen standardmäßig die Einträge seit der letzten Navigation in ein neues Dokument. Mit `{ filter: 'all' }` werden auch frühere Einträge angezeigt. Der Client hält jeweils bis zu 200 Einträge pro Seite. Die Methoden `clearConsoleMessages()` und `clearPageErrors()` leeren die jeweilige Liste.

Ein über `page.waitForEvent('popup')` erhaltenes Fenster lässt sich als eigene Seite steuern. Mit `await popup.opener()` erhältst du die öffnende Seite, solange diese noch offen ist.

## Grenzen

- Der Client reiht Befehle pro Browser ein. Bei der lokalen Schnittstelle sind Methoden und Felder nicht durchgehend kompatibel. `goto` liefert die Ziel-URL und `urlAsync()` liest die aktuelle URL. Es fehlt das übliche Response-Objekt.
- CSS, verschachtelte Locators, Text, Labels und eine Auswahl impliziter Rollen sind unterstützt. Die Berechnung zugänglicher Namen ist vereinfacht. Für Text werden literale Strings unterstützt. Regelmäßige Ausdrücke und vollständige Shadow-DOM-Suche fehlen.
- `evaluate` unterstützt einen Parameter mit verschachtelten Werten und JSHandles. Die Handles sind an ihr Dokument gebunden. Bei einem Dokumentwechsel können laufende Auswertungen abbrechen. Die Unterstützung für Frames anderer Herkunft ist auf Teile von `frame.evaluate` beschränkt.
- Freigegebene Funktionen sind auf die Seite und Frames desselben Ursprungs beschränkt. Popups erben diese Funktionen nicht. Die Registrierung liefert noch kein Objekt zum Abmelden. `waitForNavigation()` wartet auf die Hauptseite und liefert `null`.
- `route`, `unroute` und `unrouteAll` unterstützen einfache URL-Muster in Chromium. Der Callback entscheidet sich innerhalb von fünf Sekunden für `fulfill`, `abort` oder `continue`. Währenddessen sind keine weiteren Treiberbefehle möglich. Der Treiber verarbeitet Ereignisse während laufender Befehle. Es fehlt eine dauerhaft aktive Ereignisschleife für Hintergrundanfragen. HAR, WebSocket-Routing und Streaming fehlen.
- Die JS-Dateien sind eine Bindung für TypeScript und die Laufzeit für Test-Callbacks. Die Browserprotokolle, Eingabesteuerung, Prozessverwaltung und Testplanung laufen in Blood. Die DOM-Prüfungen laufen als JavaScript im Tab.

`./pw verify` prüft die Bindung mit einem simulierten Treiber und mit drei echten Browsern. Eine TS-Spec mit dem Standardimport steht in [guest.spec.ts](../examples/guest.spec.ts).
