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

## Selektoren und Frames

`page.$(selector, { strict: true })` liefert bei keinem Treffer `null` und meldet mehrere Treffer als Fehler. `waitForSelector` auf einer Seite oder einem Element unterstützt `attached`, `visible`, `hidden` und `detached`. Beim Warten auf ein Element in einem Frame wird dessen Inhalt nach einem Austausch erneut durchsucht. Der Ausgangspunkt eines ElementHandles bleibt an sein Dokument gebunden.

`frameLocator()` durchsucht Frames desselben Ursprungs. Treffer in mehreren Frames sind mehrdeutig, auch bei `count()`. Über `selectors.register` registrierte Funktionen und Objektliterale werden als Code im Browser ausgeführt. Nur vertrauenswürdige Quellen verwenden.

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

## HTTP und Browserkontexte

`page.goto()` und `page.reload()` liefern die Antwort auf die Hauptanfrage oder `null`, etwa bei einem Sprung zu einem Anker. Bestehende Aufrufer, die bisher eine URL als Rückgabewert erhielten, verwenden jetzt `page.url()`. `urlAsync()` fragt die URL im Browser ab.

```js
await page.route('**/save', route => route.fulfill({ status: 201, json: { saved: true } }));
const [response] = await Promise.all([
  page.waitForResponse('**/save'),
  page.getByRole('button', { name: 'Speichern' }).click(),
]);
console.log(response.status(), await response.json());
```

Die neueste passende Route läuft zuerst. `fallback()` gibt die Anfrage mit optionalen Änderungen an die nächste Route weiter. `continue()` sendet sie an den Server, `abort()` bricht sie ab. `waitForRequest()` und `waitForResponse()` akzeptieren auch reguläre Ausdrücke, Prädikate, ein Zeitlimit und ein Abbruchsignal.

`page.request` und `context.request` verwenden dieselbe HTTP-Schnittstelle. Vor einem Aufruf liest sie die Cookies des Kontexts und überträgt anschließend Änderungen zurück. Gleichzeitig laufende Anfragen haben keine gemeinsame Transaktion.

## Grenzen

- Der Treiber verarbeitet Befehle pro Browser nacheinander. Längere DOM-Prüfungen geben die Verbindung zwischen Versuchen frei. `waitForNavigation()` beobachtet die Hauptseite. Bei Hintergrundanfragen liest der Client die Ereignisse regelmäßig aus der Browserverbindung.
- Aufrufe des Treibers direkt aus einem Route-Callback sind noch nicht unterstützt. Bei synchroner Navigation muss die Entscheidung innerhalb von fünf Sekunden vorliegen. Bei einer laufenden Auswertung oder Ereignisabfrage kann eine Anfrage bis zu 30 Sekunden offen bleiben. HAR, WebSocket-Routing und Streaming fehlen.
- `evaluate` unterstützt einen Parameter mit verschachtelten Werten und JSHandles. Die Handles sind an ihr Dokument gebunden. Bei einem Dokumentwechsel können laufende Auswertungen abbrechen. Frames anderer Herkunft unterstützen ausgewählte Aktionen und ARIA-Snapshots. Verschachtelte Frames anderer Herkunft, transformierte Screenshot-Ausschnitte und Referenzen über Prozessgrenzen hinweg sind nur teilweise abgedeckt.
- Freigegebene Funktionen sind auf die Seite und Frames desselben Ursprungs beschränkt. Popups erben diese Funktionen nicht. Die Registrierung liefert noch kein Objekt zum Abmelden.
- Die JS-Dateien sind eine Bindung für TypeScript und die Laufzeit für Test-Callbacks. Die Browserprotokolle, Eingabesteuerung, Prozessverwaltung und Testplanung laufen in Blood. Die DOM-Prüfungen laufen als JavaScript im Tab.

`./pw verify` prüft die Bindung mit einem simulierten Treiber und mit drei echten Browsern. Eine TS-Spec mit dem Standardimport steht in [guest.spec.ts](../examples/guest.spec.ts).
