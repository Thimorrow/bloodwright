# Playwright-Client für Blood

Der Client setzt Node ab 22.18 und den kompilierten Blood-Treiber voraus. Getestet wurde mit Node 25.9.0. Er benötigt keine installierten npm-Pakete. Für den Bildvergleich enthält er eine ISC-lizenzierte Kopie von [pixelmatch](third_party/pixelmatch.js). Die Typen stehen in [index.d.ts](index.d.ts) und [test.d.ts](test.d.ts). Die Browser-Builds kommen aus Playwright 1.66.1.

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

`frame.frameElement()`, `element.contentFrame()` und `element.ownerFrame()` verknüpfen die Frame- und Elementobjekte. Bei einer Navigation mit `frame.goto()` gehört die Antwort zum betroffenen Frame. `frame.waitForURL()`, `frame.waitForLoadState()` und `frame.waitForNavigation()` beobachten diesen Frame. Ein entferntes Frame-Objekt lässt sich nicht für ein neu eingefügtes Element wiederverwenden. Bei `content({ includeShadow: true })` werden offene Shadow Roots mit ausgegeben.

## Maus und Formulare

Mit `browser.newContext({ hasTouch: true })` stehen `page.tap()`, `locator.tap()` und `elementHandle.tap()` für native Berührungen bereit. Der Treiber prüft Sichtbarkeit, Position und Verdeckung. Ein Probelauf mit `trial: true` verhindert die Aktivierung, kann aber Pointer-Ereignisse beim Betreten und Verlassen auslösen. Touch-Eingaben in Frames anderer Herkunft sind noch nicht abgedeckt.

Auf Seiten und Locators unterstützen `click`, `hover`, `check`, `uncheck` und `setChecked` die Optionen `timeout`, `position`, `scroll`, `trial` und `force`. Die Position zählt ab der Innenkante des Rahmens. Mit `scroll: 'none'` bleibt die Scrollposition bei der Zielsuche unverändert. `trial: true` prüft die Aktion ohne Mauseingabe. `force: true` überspringt unter anderem die Prüfung auf verdeckende Elemente. Ein Zielpunkt im sichtbaren Bereich bleibt erforderlich.

Beim Anklicken eines Labels prüft der Treiber den Zustand des zugehörigen Kontrollfelds. Bei bereits passendem Zustand entfällt der Klick. Ein ausgewählter Radio-Button lässt sich nur durch die Wahl eines anderen Felds derselben Gruppe abwählen. `focus` und `blur` unterstützen ein eigenes Zeitlimit.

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

`context.exposeFunction()`, `context.exposeBinding()` und `context.addInitScript()` gelten auch für neue Seiten im Kontext. Die Registrierung liefert ein Objekt mit `dispose()`. Init-Skripte laufen bei der Erstellung eines Dokuments. Das Abmelden entfernt ihre Wirkung für künftige Dokumente. Es macht bereits ausgeführte DOM-Änderungen nicht rückgängig.

Mit `exposeFunctions` können einzelne Auswertungen Funktionen als Argumente bekommen. Das folgende Beispiel registriert keinen globalen Funktionsnamen.

```js
const value = await page.evaluate(
  async ({ double }) => double(21),
  { double: n => n * 2 },
  { exposeFunctions: true },
);
```

`await page.removeAllListeners('console', { behavior: 'wait' })` wartet auf bereits laufende Handler. `ignoreErrors` verwirft spätere Fehler dieser Handler. `context.on('framenavigated', handler)` beobachtet die Frames aller Seiten des Kontexts.

`page.consoleMessages()` und `page.pageErrors()` zeigen standardmäßig die Einträge seit der letzten Navigation in ein neues Dokument. Mit `{ filter: 'all' }` werden auch frühere Einträge angezeigt. Der Client hält jeweils bis zu 200 Einträge pro Seite. Die Methoden `clearConsoleMessages()` und `clearPageErrors()` leeren die jeweilige Liste.

Ein über `page.waitForEvent('popup')` erhaltenes Fenster lässt sich als eigene Seite steuern. Mit `await popup.opener()` erhältst du die öffnende Seite, solange diese noch offen ist.

Über `page.on('websocket', ...)` oder `page.waitForEvent('websocket')` erhältst du ein WebSocket-Objekt mit `url()` und `isClosed()`. Die Ereignisse `framesent` und `framereceived` liefern `{ payload }` mit einem String oder einem Node-Buffer. `socketerror` liefert eine Fehlermeldung, `close` das geschlossene Objekt. `socket.waitForEvent()` unterstützt Prädikate, Zeitlimits und Abbruchsignale. Ein Dokumentwechsel beendet die Beobachtung der bisherigen Verbindungen.

## Downloads

Seite und Kontext melden `download`, sobald der Browser den Dateinamen vorgeschlagen hat. Registriere den Listener vor dem Klick. Für einen Alt-Klick unterstützt `click` die Option `{ modifiers: ['Alt'] }`.

```js
const [download] = await Promise.all([
  page.waitForEvent('download'),
  page.getByText('Export').click(),
]);
await download.saveAs('export/daten.csv');
```

`page()`, `url()` und `suggestedFilename()` liefern die Metadaten. Verwende für `saveAs()` einen eigenen Zielpfad, da der Vorschlag von der Website stammen kann. `path()`, `saveAs()`, `createReadStream()`, `failure()` und `delete()` warten auf das Ende der Übertragung. `cancel()` bricht laufende Downloads ab. Bei Erfolg liefert `failure()` den Wert `null`. Eine Navigation, die zu einem Download wird, meldet den Fehler `Download is starting`.

Der Treiber legt pro Kontext einen privaten Ordner an. Mit `launch({ downloadsPath })` lässt sich dessen übergeordnetes Verzeichnis festlegen. Ohne `downloadsPath` verwendet der Treiber `artifactsDir` oder das temporäre Browserprofil. Beim Schließen des Kontexts oder Browsers entfernt er den privaten Ordner. Separat gespeicherte Kopien außerhalb des Ordners bleiben bestehen. Mit `acceptDownloads: false` meldet der Kontext weiterhin Ereignisse, verweigert aber den Dateizugriff. Persistente Kontexte sind nicht unterstützt.

## HTTP und Browserkontexte

`page.goto()`, `page.reload()`, `page.goBack()` und `page.goForward()` liefern die Antwort auf die Hauptanfrage oder `null`, etwa bei einem Sprung zu einem Anker oder am Ende des Verlaufs. Die aktuelle Adresse steht in `page.url()`. `urlAsync()` fragt die URL im Browser ab.

Diese Methoden sowie `page.setContent()`, `page.waitForURL()` und `page.waitForNavigation()` warten standardmäßig auf `load`. Mit `{ waitUntil: 'commit' }` lässt sich das neue Dokument bereits nach dem Navigationswechsel nutzen. Weitere Wartezustände sind `domcontentloaded` und `networkidle`. `await page.waitForLoadState('load')` wartet anschließend auf das vollständige Laden. Das Zeitlimit `timeout` wird in Millisekunden angegeben. Bei `0` entfällt das Zeitlimit des Clients. `context.setDefaultNavigationTimeout()` setzt die Vorgabe im Kontext. Eigene Fristen einer Seite haben Vorrang.

```js
await page.route('**/save', route => route.fulfill({ status: 201, json: { saved: true } }));
const [response] = await Promise.all([
  page.waitForResponse('**/save'),
  page.getByRole('button', { name: 'Speichern' }).click(),
]);
console.log(response.status(), await response.json());
```

Mit `context.route()` gelten Regeln für bestehende und neue Seiten des Kontexts. Zuerst laufen die Regeln der Seite, dann die des Kontexts, jeweils mit der neuesten passenden Regel zuerst. `{ times: 1 }` zählt bei einer Kontextregel über alle Seiten hinweg. `unroute(pattern, handler?)` und `unrouteAll()` entfernen nur Regeln der jeweiligen Seite oder des jeweiligen Kontexts.

`route.fetch()` ruft die Ressource über den HTTP-Client des Kontexts ab. Mit `await route.fulfill({ response, body })` lässt sich der Inhalt der Antwort ersetzen. `fallback()` gibt die Anfrage mit optionalen Änderungen an die nächste Route weiter. `continue()` sendet sie an den Server, `abort()` bricht sie ab. `waitForRequest()` und `waitForResponse()` akzeptieren auch reguläre Ausdrücke, Prädikate, ein Zeitlimit und ein Abbruchsignal.

`page.request` und `context.request` verwenden dieselbe HTTP-Schnittstelle. Vor einem Aufruf liest sie die Cookies des Kontexts und überträgt anschließend Änderungen zurück. Gleichzeitig laufende Anfragen haben keine gemeinsame Transaktion.

## Assertions

Die DOM-Matcher von `expect` wiederholen ihre Prüfung bis zum Erfolg, zum Ablauf von `timeout` oder zum Abbruch über ein `AbortSignal`. Standardmäßig beträgt die Frist fünf Sekunden. Beim Vergleich mit der Microsoft-Suite gelten deren zehn Sekunden. Fehler enthalten in `matcherResult` unter anderem die letzte Beobachtung und das Aufrufprotokoll. `page.close({ reason })` gibt den Grund an laufende Assertions weiter.

```js
await expect(page).toHaveURL(url => url.pathname === '/liste');
await expect(page).toMatchAriaSnapshot(`
  - heading /Gäste/ [level=1]
  - list:
    - /children: equal
    - listitem: Ada
`, { timeout: 2000 });
```

Der ARIA-Vergleich auf einer Seite beginnt bei `body`. Die Vorlagen unterstützen eingerückte Rollenlisten, Text, reguläre Ausdrücke, Zustände und die Modi `contain`, `equal` und `deep-equal`. Der Parser deckt einen Teil von YAML ab. `page.addLocatorHandler(locator, handler, { times, noWaitAfter })` registriert eine Prüfung vor DOM-Assertions. Standardmäßig wartet die Assertion anschließend auf das Ausblenden des Auslösers. `removeLocatorHandler(locator)` entfernt die Registrierung. Bei Eingabeaktionen werden die Handler bisher nicht ausgeführt.

Im Test-Runner vergleicht `toHaveScreenshot('seite.png')` eine einzelne Aufnahme mit `<Spec-Datei>-snapshots/seite-<Browser>.png`. Unterstützt sind gleich große, nicht verschachtelte 8-Bit-RGB- und RGBA-PNGs bis 32 Millionen Pixel. Bei abweichenden Pixeln liegen Aufnahme und Differenzbild im Ausgabeordner des Testversuchs. Der Matcher aktualisiert keine Referenzbilder und unterstützt bisher keine Vergleichsoptionen.

## Verbindungen, Sprache und Zeitzone

`browser.newContext({ offline: true })` startet die Seiten ohne Netzwerk. `await context.setOffline(false)` schaltet die Verbindung wieder ein. Das gilt auch für weitere Tabs und Popups im selben Kontext. Die separate HTTP-Fixture im Runner läuft außerhalb dieses Browser-Netzwerks.

`locale`, `timezoneId` und `userAgent` lassen sich pro Kontext setzen. Das betrifft zum Beispiel die Formatierung von Datum und Zahlen im Dokument. Worker übernehmen nicht in jedem Browser alle Einstellungen. Ein eigener User-Agent allein bildet kein vollständiges Gerät nach.

`form` akzeptiert auch textbasierte `FormData`. Für Dateien und wiederholte Einträge eignet sich `multipart`. Der Client liest Dateien und Node-Dateistreams vor dem Versand in den Speicher. [HTTP-Client](../api/README.md)

## Speicher und Berechtigungen

`browser.newContext()` und `browser.newPage()` übernehmen `storageState` als Objekt oder JSON-Dateipfad. Cookies und lokaler Speicher sind vor dem ersten Seitenaufruf verfügbar. Für bisher geschlossene HTTP(S)-Ursprünge beantwortet der Treiber interne Anfragen mit einer leeren Seite. Eine spätere Navigation spielt den Zustand nicht erneut ein.

```js
const state = await context.storageState({ path: 'test-results/state.json', indexedDB: true });
const page = await browser.newPage({
  storageState: state,
  permissions: ['geolocation'],
  geolocation: { latitude: 48.14, longitude: 11.58 },
});
await page.goto('http://127.0.0.1:8080/');
await page.localStorage.setItem('theme', 'dark');
await page.close();
```

`page.localStorage` und `page.sessionStorage` bieten `items()`, `getItem()`, `setItem()`, `removeItem()` und `clear()` für das aktuell geladene Dokument. Sitzungsspeicher gehört nur zum Tab und wird nicht exportiert. `context.setStorageState(state)` ersetzt Cookies und lokalen Speicher. Mit `{ clear: false }` lassen sich Werte ergänzen.

`indexedDB`, `opfs` und `credentials` aktivieren den jeweiligen Export einzeln. IndexedDB unterstützt unter anderem Datumswerte, Maps, Sets und typisierte Arrays. OPFS setzt Browserunterstützung voraus und ist in flüchtigen WebKit-Kontexten nicht verfügbar. `context.credentials` verwaltet virtuelle Testeinträge mit `create`, `get` und `delete`. Anmeldungen im Browser über WebAuthn sind nicht implementiert. Zustandsdateien können Cookies und private Testschlüssel enthalten. Nur synthetische Daten verwenden und Dateien aus Git heraushalten.

Welche Berechtigungen verfügbar sind, hängt von der Engine ab. `grantPermissions` ergänzt die Freigaben pro Ursprung. `clearPermissions()` setzt sie für bestehende und künftige Seiten zurück. Mit `javaScriptEnabled: false` werden Seitenskripte deaktiviert. In Firefox funktionieren dann nur synchrone Auswertungen zuverlässig.

## Grenzen

- Der Treiber verarbeitet Befehle pro Browser nacheinander. Längere DOM-Prüfungen geben die Verbindung zwischen Versuchen frei. `waitForNavigation()` beobachtet die Hauptseite. Bei Hintergrundanfragen liest der Client die Ereignisse regelmäßig aus der Browserverbindung.
- Route-Callbacks können Regeln ändern, Cookies abfragen und setzen und den HTTP-Client verwenden. Andere direkte Treiberaufrufe im Callback sind noch nicht unterstützt. Bei synchroner Navigation muss die Entscheidung innerhalb von fünf Sekunden vorliegen. Bei einer laufenden Auswertung oder Ereignisabfrage kann eine Anfrage bis zu 30 Sekunden offen bleiben. HAR, WebSocket-Routing und Streaming fehlen.
- `evaluate` unterstützt einen Parameter mit verschachtelten Werten und JSHandles. Die Handles sind an ihr Dokument gebunden. Bei einem Dokumentwechsel können laufende Auswertungen abbrechen. Frames anderer Herkunft unterstützen ausgewählte Aktionen und ARIA-Snapshots. Verschachtelte Frames anderer Herkunft, transformierte Screenshot-Ausschnitte und Referenzen über Prozessgrenzen hinweg sind nur teilweise abgedeckt.
- Freigegebene Funktionen sind auf die Seite und Frames desselben Ursprungs beschränkt. Popups bekommen Registrierungen des Kontexts. Die Initialisierung eines Popups kann mit dem ersten Seitenskript konkurrieren.
- Die JS-Dateien sind eine Bindung für TypeScript und die Laufzeit für Test-Callbacks. Die Browserprotokolle, Eingabesteuerung, Prozessverwaltung und Testplanung laufen in Blood. Die DOM-Prüfungen laufen als JavaScript im Tab.

`./pw verify` prüft die Bindung mit einem simulierten Treiber und mit drei echten Browsern. Eine TS-Spec mit dem Standardimport steht in [guest.spec.ts](../examples/guest.spec.ts).
