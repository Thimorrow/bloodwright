# Playwright-Client für Blood

Der Client setzt Node 24 LTS (ab 24.11.0) oder Node ab 25.9.0 und den kompilierten Blood-Treiber voraus. Er benötigt keine installierten npm-Pakete, außer `playwright-core` für den Vergleich von JPEG- und WebP-Vorlagen. Für den Bildvergleich enthält er eine ISC-lizenzierte Kopie von [pixelmatch](third_party/pixelmatch.js) und eine Portierung von Playwrights [SSIM-Vergleich](third_party/ssim-cie94.js). Die Typen stehen in [index.d.ts](index.d.ts) und [test.d.ts](test.d.ts). Die Browser-Builds kommen aus Playwright 1.66.1.

Für isolierte Testseiten lässt sich `bypassCSP: true` beim Anlegen eines Browserkontexts setzen. Standardmäßig bleibt die Content Security Policy der Seite aktiv. Die Option ändert die Browser-Sandbox nicht.

Mit `node client/cli/main.js launch-server --browser chromium --config optionen.json` startet ein lokaler BrowserServer und schreibt seinen WebSocket-Endpunkt auf die Standardausgabe. Die optionale JSON-Datei enthält die Argumente für `launchServer`. Bei einem Lesefehler endet der Prozess mit Status 1.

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

Mit `chromium.launch({ slowMo: 100 })` wartet der Client nach unterstützten Aktionen wie Klicken, Tippen und Navigieren jeweils 100 ms. Die Verzögerung gilt auch für Firefox und WebKit. Abfragen, interne Wiederholungen und die Verarbeitung von Ereignissen laufen weiter.

Mit `context.newPage({ background: true })` öffnet Chromium einen Tab im Hintergrund. Ein Seitenwechsel im Treiber aktiviert den Tab nicht. Dafür gibt es `page.bringToFront()`. Die Chromium Headless Shell hat keine Tabs. In isolierten Chromium-Kontexten lehnt `goto` interne Seiten wie `chrome://settings` ab, die den Browser zum Absturz bringen können.

Für eine mit `context.newPage()` erstellte Seite stößt `page.close({ runBeforeUnload: true })` das Schließen an. Wer den Bestätigungsdialog bearbeiten will, registriert vorher einen Listener für `dialog`. Nach `dialog.dismiss()` bleibt die Seite nutzbar. Wer nach der Bestätigung auf das Schließen angewiesen ist, wartet zusätzlich auf `close`. Ohne diese Option schließt die Seite direkt. Bei `browser.newPage()` schließt der zugehörige Kontext auch mit dieser Option direkt.

`browser.browserType()` gibt das Objekt zurück, das den Browser gestartet hat. Dessen `executablePath()` zeigt den Standardpfad für die Engine. Eine Pfadangabe in `launch({ executablePath })` gilt für diesen Start. `browser.version()` liefert synchron die Browserversion. Chromium und Firefox melden sie über ihr Protokoll. WebKit verwendet wie die Playwright-Referenz die Version des festgelegten Safari-Profils, auch bei einem eigenen WebKit-Pfad.

Bei den lokalen Client-Tests von `./pw verify` unter macOS verwendet Firefox für frische temporäre Profile ohne eigene Einstellungen keine automatische Systemproxy-Erkennung. So wartet der erste lokale Aufruf nicht auf die Proxy-Suche. Explizite Browser- und Kontext-Proxys bleiben aktiv.

## Selektoren und Frames

`await locator.normalize()` sucht den aktuellen Treffer und gibt einen neuen Locator mit einem wiederverwendbaren Selektor zurück. Das funktioniert auch bei Frames und gültigen Snapshot-Referenzen. Bei mehreren Treffern entscheidet die Einstellung `strictSelectors`.

Viele DOM-Aktionen und Abfragen akzeptieren `{signal: controller.signal}`. Ein vorher abgebrochenes Signal verhindert die Aktion. Bei einem Abbruch während der Ausführung kann ein schon gesendeter Befehl noch wirken. Der Client wartet bis zu einer Sekunde auf ihn. Der Fehler hat den Namen `AbortError` und enthält den Abbruchgrund in `cause`. Siehe [Umfang und Einschränkungen](ABORT-SIGNAL.md).

`page.textContent` und `frame.textContent` lesen standardmäßig den ersten Treffer. Bei `strictSelectors: true` im Kontext verlangen sie genau einen Treffer. Die Option `strict` am einzelnen Aufruf geht vor. Locators bleiben strikt. Andere ältere Selektormethoden beachten die Kontextoption noch nicht durchgängig.

Mit `browser.newContext({ locateOnlyVisible: true })` finden Locators nur sichtbare Elemente. `first()`, `last()` und `nth()` zählen dann nur sichtbare Treffer. Ein ausdrücklicher Filter wie `filter({ visible: false })` hat an seiner Stelle Vorrang. Äußere Teile einer Kette und innere Locators von `filter`, `and` und `or` werden nur vor `first()`, `last()` und `nth()` gefiltert. Selektormethoden wie `page.$$` bleiben unverändert. In `test.use` wird die Option über `contextOptions` gesetzt.

`page.$(selector, { strict: true })` liefert bei keinem Treffer `null` und meldet mehrere Treffer als Fehler. `waitForSelector` auf einer Seite oder einem Element unterstützt `attached`, `visible`, `hidden` und `detached`. Beim Warten auf ein Element in einem Frame wird dessen Inhalt nach einem Austausch erneut durchsucht. Der Ausgangspunkt eines ElementHandles bleibt an sein Dokument gebunden.

`frameLocator()` durchsucht auch verschachtelte Frames anderer Herkunft. Der Treiber sucht das Ziel nach einem Dokumentwechsel erneut und prüft vor einem Klick die Sichtbarkeit in jedem übergeordneten Frame. Touch, Datei-Uploads, Screenshots, Drag-and-drop und ARIA-Snapshots sind bei solchen Frames noch eingeschränkt. Treffer in mehreren Frames sind mehrdeutig, auch bei `count()`. Über `selectors.register` registrierte Funktionen und Objektliterale werden als Code im Browser ausgeführt. Nur vertrauenswürdige Quellen verwenden.

Bei `selectors.register(name, script, { contentScript: true })` führt `page.$` die Suche im Hauptdokument in einer isolierten JavaScript-Umgebung aus. Der zurückgegebene Handle verweist auf denselben DOM-Knoten im Seitenkontext. Enthält die Kette auch eine benutzerdefinierte Engine ohne diese Option, läuft die gesamte Suche im Seitenkontext. Das gilt auch für `page.$$eval`.

`frame.frameElement()`, `element.contentFrame()` und `element.ownerFrame()` verknüpfen die Frame- und Elementobjekte. Bei einer Navigation mit `frame.goto()` gehört die Antwort zum betroffenen Frame. `frame.waitForURL()`, `frame.waitForLoadState()` und `frame.waitForNavigation()` beobachten diesen Frame. Ein entferntes Frame-Objekt lässt sich nicht für ein neu eingefügtes Element wiederverwenden. Bei `content({ includeShadow: true })` werden offene Shadow Roots mit ausgegeben.

## Maus und Formulare

Ein vorhandenes `Frame`-Objekt verwendet die Identität des Frames, wenn du Felder ausfüllst, Optionen wählst oder eine Datei hochlädst. Damit bleibt das Ziel auch dann dasselbe, wenn die Seite einen weiteren Frame davor einfügt. Der [Regressionstest](test/frame-actions-native.test.js) prüft in allen drei Browsern Eingaben, Kontrollkästchen, Auswahllisten, Doppelklick, Upload, Drag-and-drop und Touch in eingebetteten Dokumenten gleicher und anderer Herkunft.

Mit `browser.newContext({ hasTouch: true })` stehen `page.tap()`, `frame.tap()`, `locator.tap()` und `elementHandle.tap()` für native Berührungen bereit. Der Treiber prüft Sichtbarkeit, Position und Verdeckung. Ein Probelauf mit `trial: true` verhindert die Aktivierung, kann aber Pointer-Ereignisse beim Betreten und Verlassen auslösen.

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

`page.evaluate(42)` und `page.evaluate(false)` werten auch primitive Ausdrücke aus. Wie bei Playwright wird ein direkt übergebenes `bigint` als Dezimalzahl ausgewertet. Für verlustfreie große Ganzzahlen übergib den Wert als Argument einer Funktion, etwa `page.evaluate(n => n, 9007199254740993n)`.

Mit `exposeFunctions` können einzelne Auswertungen Funktionen als Argumente bekommen. Das folgende Beispiel registriert keinen globalen Funktionsnamen.

```js
const value = await page.evaluate(
  async ({ double }) => double(21),
  { double: n => n * 2 },
  { exposeFunctions: true },
);
```

Mit `page.on('crash', handler)` lässt sich ein abgestürzter Renderer erkennen. Der Handler erhält die Seite. Offene Wartevorgänge und nachfolgende Aktionen melden `Page crashed`. Die Seite bleibt bis zum Schließen über `context.pages()` sichtbar.

`page.on('error', handler)` empfängt Fehler aus anderen Event-Handlern der Seite. Das gilt auch für abgelehnte Promises. Fehler aus Skripten im Browser meldet weiterhin `pageerror`. Bei einem Fehler im `error`-Handler selbst wird dieser nicht erneut aufgerufen.

`await page.removeAllListeners('console', { behavior: 'wait' })` wartet auf bereits laufende Handler. `ignoreErrors` verwirft spätere Fehler dieser Handler. `context.on('framenavigated', handler)` beobachtet die Frames aller Seiten des Kontexts.

`page.consoleMessages()` und `page.pageErrors()` zeigen standardmäßig die Einträge seit der letzten Navigation in ein neues Dokument. Mit `{ filter: 'all' }` werden auch frühere Einträge angezeigt. Der Client hält jeweils bis zu 200 Einträge pro Seite. Die Methoden `clearConsoleMessages()` und `clearPageErrors()` leeren die jeweilige Liste.

Ein über `page.waitForEvent('popup')` erhaltenes Fenster lässt sich als eigene Seite steuern. Mit `await popup.opener()` erhältst du die öffnende Seite, solange diese noch offen ist.

Über `page.on('websocket', ...)` oder `page.waitForEvent('websocket')` erhältst du ein WebSocket-Objekt mit `url()` und `isClosed()`. Die Ereignisse `framesent` und `framereceived` liefern `{ payload }` mit einem String oder einem Node-Buffer. `socketerror` liefert eine Fehlermeldung, `close` das geschlossene Objekt. `socket.waitForEvent()` unterstützt Prädikate, Zeitlimits und Abbruchsignale. Ein Dokumentwechsel beendet die Beobachtung der bisherigen Verbindungen.

`page.routeWebSocket('**/events', socket => socket.onMessage(data => socket.send(data)))` richtet einen Echo-Server für neue Verbindungen ein. Mit `socket.connectToServer()` kann der Browser die Verbindung zum echten Ziel übernehmen. Regeln der Seite haben Vorrang vor `context.routeWebSocket()`. Bereits offene Verbindungen bleiben unverändert. Sehr frühe Verbindungen in Popups können der Installation zuvorkommen. Bei URL-Prädikaten und `URLPattern` laufen auch nicht passende Verbindungen durch eine Weiterleitung mit synthetischen Ereignissen.

## Browserzeit

`page.clock` und `context.clock` steuern dieselbe Uhr. `setFixedTime` fixiert die Uhrzeit, während Timer weiterlaufen. Mit `install`, `pauseAt`, `runFor`, `fastForward`, `setSystemTime` und `resume` lassen sich Timer im Browser steuern. Die Testfristen des Treibers laufen in Echtzeit weiter. Die Simulation gilt für Dokumente, die das Initialisierungsskript erhalten. Separate Chromium-Frameprozesse und Idle-Callbacks sind noch nicht vollständig abgedeckt. Pro Zeitschritt sind höchstens 10.000 Timer-Aufrufe möglich.

## Dedizierte Web-Worker

`page.workers()` liefert die derzeit bekannten dedizierten Worker. Mit `page.waitForEvent('worker')` kannst du auf einen neu gestarteten Worker warten. `worker.url()` liefert die vom Browser gemeldete Adresse. Firefox kann relative Skriptadressen melden. `worker.evaluate()` führt eine Funktion oder einen Ausdruck im Worker aus, wartet auf ein zurückgegebenes Promise und überträgt das Ergebnis als Wert. Bei Beendigung des Workers wird `close` ausgelöst. Noch laufende Auswertungen werden dann abgewiesen.

Eine Konsolenausgabe wird als dieselbe Nachricht an Worker, Seite und Kontext gemeldet. `message.worker()` identifiziert den Worker und ergibt bei Seitenausgaben `null`. `worker.evaluateHandle()` und `message.args()` liefern Handles aus dem zugehörigen Worker. `context.setOffline()` schaltet in Chromium auch den Netzwerkzugriff von Service Workern um. Beim Schließen des Kontexts trennt der Treiber die CDP-Sitzungen der Service Worker. Die erste Skriptanfrage lässt sich über `context.route()` abfangen. Bei einem Update gibt Chromium die Skriptanfrage nicht zuverlässig zur Bearbeitung frei. Ereignisse von Service Workern und Shared Worker sind über die öffentliche Worker-API noch nicht vollständig zugänglich.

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

Der Treiber legt pro Kontext einen privaten Ordner an. Mit `launch({ downloadsPath })` lässt sich dessen übergeordnetes Verzeichnis festlegen. Ohne `downloadsPath` verwendet der Treiber `artifactsDir` oder das temporäre Browserprofil. Beim Schließen des Kontexts oder Browsers entfernt er den privaten Ordner. Separat gespeicherte Kopien außerhalb des Ordners bleiben bestehen. Mit `acceptDownloads: false` meldet der Kontext weiterhin Ereignisse, verweigert aber den Dateizugriff. Das gilt auch für den Standardkontext eines persistenten Profils oder einer CDP-Verbindung.

## Videos

`recordVideo` zeichnet jede Seite eines Kontexts in eine eigene WebM-Datei auf, auch Popups. Die Option funktioniert mit `browser.newContext()`, `browser.newPage()` und in Chromium mit `launchPersistentContext()`.

```js
const context = await browser.newContext({ recordVideo: { dir: 'artifacts/videos' } });
const page = await context.newPage();
await page.goto('http://127.0.0.1:8080/');
await context.close();
if (behalten) await page.video().saveAs('artifacts/ablauf.webm');
await page.video().delete();
```

`page.close()` und `context.close()` warten, bis die Datei vollständig ist. `path()` liefert den Pfad sofort. `saveAs()` und `delete()` warten auf das Ende der Aufnahme. Rufe `saveAs()` auf, solange der Browser läuft. `delete()` funktioniert auch danach. Ohne `recordVideo` liefert `page.video()` den Wert `null`. Ohne `dir` landen die Dateien in `artifactsDir` oder in einem temporären Ordner, der mit dem Browser verschwindet.

Ohne `size` wird der Viewport auf höchstens 800 × 800 verkleinert, bei `viewport: null` sind es 800 × 600. `fps` steht auf 25. `showActions` ist nicht umgesetzt und wird abgelehnt. In Firefox zeigt das Video der öffnenden Seite ab dem Öffnen eines Popups dessen Inhalt, wie bei Playwright 1.66.1.

Die Aufnahme verwendet das ffmpeg aus `./pw install`. `BLOOD_FFMPEG` legt einen anderen Pfad fest. Schlägt ffmpeg fehl, schließt die Seite trotzdem. Der Client gibt eine Warnung aus und `saveAs()` meldet den Fehler. Videos zeigen den vollständigen Seiteninhalt. Verwende nur Testdaten.

## Android im lokalen Emulator

`_android.devices()` berücksichtigt ausschließlich den über `BLOOD_TEST_ANDROID_EMULATOR` ausgewählten, dedizierten Testemulator. Ohne Auswahl liefert die Methode eine leere Liste. Der ADB-Server muss lokal laufen. Der Client bindet alle Vorgänge an die bei der Auswahl gelesene Transport-ID.

`device.open('shell:…')` öffnet einen Datenstrom. Der Socket liefert Buffer über `data`, akzeptiert Buffer mit `write()` und meldet das Ende über `close`. `device.close()` beendet auch die offenen Verbindungen. Andere ADB-Dienste sind über `open()` nicht verfügbar.

`device.push(file, path, { mode })` überträgt einen Buffer oder eine lokale Datei in das Testverzeichnis `/data/local/tmp/`. Der Standardmodus ist `0o644`. Der Aufruf wartet auf die Bestätigung des Emulators. Verwende nur für den Test vorgesehene Dateien.

Für Selektoren, Gesten und `device.input` verbindet sich der Client zuerst mit dem laufenden Playwright-Android-Treiber. Fehlt der Socket, startet er den installierten Testtreiber. Nur wenn `BLOOD_ANDROID_DRIVER_DIR` gesetzt ist, installiert er vorher `android-driver.apk` und `android-driver-target.apk` aus diesem Verzeichnis. Mit `omitDriverInstall: true` entfällt dieser Installationsschritt. Verwende ausschließlich vertrauenswürdige APKs. `device.installApk()` akzeptiert einen Pfad oder Buffer und unterstützt die Optionen `-r`, `-t` und ein abschließendes `-S`. Das Zeitlimit für UI-Aufrufe umfasst die Warteschlange und den Verbindungsaufbau. `wait` wartet standardmäßig auf ein Element, mit `state: 'gone'` auf sein Verschwinden. Bei WebViews ohne numerische Prozess-ID gibt `pid()` den Wert `-1` und `pkg()` eine leere Zeichenkette zurück.

`device.launchBrowser()` ist für ein dediziertes Testgerät mit installiertem, beendetem Chrome ausgelegt. Der Client reserviert die Startdatei nur, wenn sie noch nicht existiert. Er verbindet den Chromium-Treiber mit dem Android-Socket. Beim Schließen des Kontexts prüft er vor dem Beenden die Prozess-ID. Chrome verwendet den App-Speicher des Testemulators. Verwende deshalb einen frischen Emulator ohne persönliche Daten.

Als Startargument wird `--user-agent=…` unterstützt. Der Kontext akzeptiert unter anderem `baseURL`, `colorScheme`, Standort, Berechtigungen und `recordHar`. Als Proxy ist ein HTTP- oder HTTPS-Server ohne Zugangsdaten und Ausnahmeregeln möglich.

`_android.launchServer()` und `_android.connect(endpoint)` koordinieren über einen WebSocket jeweils einen lokalen Client. Beide Prozesse brauchen Zugriff auf denselben lokalen ADB-Server und denselben ausdrücklich ausgewählten Emulator. Bei einem abweichenden ADB-Port gib auf beiden Seiten `adbPort` an. Ein zweiter Client wartet bis zur Freigabe oder bis zum Zeitlimit. `close()` und `kill()` schließen den Server und trennen seine Clients. Der Server überträgt keine Gerätebefehle und ist mit dem Remote-Protokoll von Playwright nicht austauschbar.

## Lokales Selenium Grid

Mit `SELENIUM_REMOTE_URL=http://127.0.0.1:4444/wd/hub` (Grid 3) oder `SELENIUM_REMOTE_URL=http://127.0.0.1:4444/` (Grid 4) legt `chromium.launch()` eine WebDriver-Sitzung an. Grid und ChromeDriver müssen lokal laufen. Der Transport verbindet den Blood-Treiber über eine lokale Adresse mit Grid oder ChromeDriver. `SELENIUM_REMOTE_HEADERS` und `SELENIUM_REMOTE_CAPABILITIES` akzeptieren JSON-Objekte. Die Chrome-Optionen bleiben unter Kontrolle des Treibers. `browser.close()` löscht die Sitzung. Der Start unterstützt nur Headless-Chromium mit automatisch gewähltem Debugging-Port. `proxy`, `env` und `ignoreDefaultArgs` sind dabei nicht verfügbar.

Unter Linux und macOS wählt `channel` mit `chrome`, `chrome-beta` oder `chrome-dev` die entsprechende lokale Chrome-Installation. Das Profil bleibt temporär.

## Persistente Profile und CDP

Beides ist nur in Chromium verfügbar und für lokale Tests mit synthetischen Daten gedacht.

```js
const context = await chromium.launchPersistentContext('/tmp/mein-testprofil', { locale: 'de-DE' });
const [page] = context.pages();
await context.close(); // beendet auch den Browser, das Profil bleibt erhalten

const browser = await chromium.launch({ args: ['--remote-debugging-port=9339'] });
const client = await chromium.connectOverCDP('http://127.0.0.1:9339');
const [shared] = client.contexts();
await client.close();  // trennt nur die Verbindung
await browser.close();
```

Das Profil muss im temporären Verzeichnis des Systems liegen. Symbolische Links werden vorher aufgelöst. Ein leerer Pfad verwendet ein neues Profil, das beim Schließen entfernt wird. `launchPersistentContext` nimmt dieselben Kontextoptionen wie `newContext` an.

Unter Windows braucht WebKit in sichtbaren Fenstern mindestens 250 × 240 Pixel. Das gilt beim Erstellen des Kontexts und bei `page.setViewportSize()`.

Mit `chromium.launch({channel: 'msedge'})` lässt sich ein lokal installiertes Microsoft Edge unter Windows, macOS oder Linux auswählen. Fehlt die Installation, meldet der Client einen Fehler. Für explizite Referenzdateien gibt es die Kombination `--browser chromium --channel msedge`. Der Bericht nennt den Kanal separat.

Mit `headless: false` öffnen `launch()`, `launchPersistentContext()` und Chromiums `launchServer()` sichtbare Fenster. Unter Linux ist dafür ein Display nötig. Chromium braucht zusätzlich den vollständigen Build aus `./pw install --headed` oder einen Pfad in `CHROMIUM_HEADED`, da die Headless Shell keine Fenster öffnet. Die Sandbox bleibt aktiv.

`browser.newContext({ bypassCSP: true })` ignoriert die Content Security Policy der Seiten in Chromium, Firefox und WebKit.

Chromium blendet im Headless-Modus Scrollleisten standardmäßig aus. Mit `ignoreDefaultArgs: ['--hide-scrollbars']` bleiben sie sichtbar. Andere Standardargumente lassen sich nicht entfernen.

Für lokale Chromium-Tests sind `--use-mock-keychain`, `--password-store=basic`, `--no-proxy-server`, `--disable-http2` und `--test-third-party-cookie-phaseout` zulässig. Der Referenzproxy bleibt verpflichtend, wenn er eingerichtet ist. Mit `--host-resolver-rules=MAP app.test 127.0.0.1, MAP docs.example 127.0.0.1` lassen sich einzelne Namen unter `.test` und `.example` auf den lokalen Server abbilden. Wildcards und andere Zieladressen werden abgelehnt. Popups übernehmen `ignoreHTTPSErrors` aus ihrem Browserkontext.

Für vertrauenswürdige, entpackte Manifest-V3-Erweiterungen braucht `launchPersistentContext` einen vollständigen Chromium-Build unter `CHROMIUM` (z. B. Chrome for Testing, keine Headless Shell). Beide Argumente `--load-extension=PFAD` und `--disable-extensions-except=PFAD` müssen dieselbe kommaseparierte Liste absoluter Verzeichnisse mit `manifest.json` enthalten. Erweiterungen führen Code mit eigenen Berechtigungen aus. Verwende nur lokale Testdaten und ein Wegwerfprofil. Hintergrundskripte sind über `context.serviceWorkers()` und das Ereignis `serviceworker` erreichbar. Das veraltete `backgroundPages()` liefert eine leere Liste.

Bei einem Profilkonflikt meldet der Client den Fehler von Chromiums `ProcessSingleton`. Die Headless Shell setzt diese Profilsperre nicht. Mit `--user-agent=Mein Browser` lässt sich ein User-Agent aus druckbaren ASCII-Zeichen als einzelnes Argument übergeben.

Weitere zulässige Werte für `args` sind `--remote-debugging-port=PORT`, `--site-per-process`, `--enable-features=WebMCP` und `--disable-features=OverlayScrollbar,FluentOverlayScrollbar,OverlayScrollbars`. Ist der Port belegt, schlägt der Start fehl. `connectOverCDP` verlangt eine Loopback-Adresse mit Port, entweder über `http(s)://` oder direkt über `ws(s)://`. Weiterleitungen, eine Proxy-Option, eigene Transportobjekte und die Suche nach laufenden Browsern sind nicht unterstützt. `headers`, `timeout`, `noDefaults` und `artifactsDir` sind möglich.

Weitere zulässige Werte für `args` sind `--remote-debugging-port=PORT`, `--site-per-process`, `--enable-features=WebMCP` und `--disable-features=OverlayScrollbar,FluentOverlayScrollbar,OverlayScrollbars`. Ist der Port belegt, schlägt der Start fehl. `connectOverCDP` verlangt eine Loopback-Adresse mit Port, entweder über `http(s)://` oder direkt über `ws(s)://`. Weiterleitungen und eine Proxy-Option sind nicht unterstützt. `headers`, `timeout`, `noDefaults` und `artifactsDir` sind möglich. Mit `artifactsDir` oder `tracesDir` liegt ein laufender Trace zusätzlich als Dateien in diesem Verzeichnis.

`HTTP_PROXY` und `NO_PROXY` gelten für die Abfrage des Endpunkts, sofern der Proxy selbst auf einer Loopback-Adresse läuft. `remote-debugging://chromium?userDataDir=PFAD` liest den Port aus dem Profil. Die Namen `chrome` und `chromium` verwenden dafür `CHROME_USER_DATA_DIR`, `CHROME_CONFIG_HOME` oder `XDG_CONFIG_HOME`. Auch hier sind nur Profile im temporären Verzeichnis zulässig, das übliche Browserprofil wird nie gelesen. Statt einer Adresse nimmt `connectOverCDP` ein Transportobjekt mit `send`, `close`, `onmessage` und `onclose` an.

`launch({ channel: 'chromium' })` startet den vollständigen Browser, wenn er neben Headless Shell installiert ist. Er trennt Websites standardmäßig in eigene Prozesse.

Der erste Kontext einer Verbindung enthält alle vorhandenen Seiten, auch die aus Kontexten anderer Clients. Abgestürzte Seiten fehlen. Eine ausgelastete Seite erscheint später über das Ereignis `page`. Selbst angelegte Kontexte verschwinden beim Trennen, Seiten im Standardkontext bleiben offen. `context.close()` auf dem Standardkontext trennt die Verbindung.

## Browserserver

`chromium.launchServer()` stellt einen Browser für mehrere Clients bereit. `connect` akzeptiert `ws://` und `wss://`. Ein anderer Name als `localhost` muss vollständig auf Loopback-Adressen verweisen. Videos entstehen im Verzeichnis `artifactsDir` des Servers oder in einem temporären Verzeichnis. `path()` von Videos und Downloads schlägt bei einer solchen Verbindung fehl, `saveAs()` legt eine Kopie an. `page.pause()` kehrt sofort zurück.

`./pw run-server` startet für jeden Client einen eigenen Browser und beendet ihn mit der Verbindung. Der Pfad der Adresse ist ohne `--path` ein zufälliges Geheimnis. `--allowed-hosts`, `--max-clients`, `--artifacts-dir`, `--host` und `--port` sind möglich. Der Server endet, wenn seine Standardeingabe schließt. Nur hier erreicht der Browser mit `connect(url, { exposeNetwork: '<loopback>' })` Hosts über den Client. Der Client prüft das Muster selbst, bevor er eine Verbindung öffnet. Die Haupt- und Nebenversion in einem `User-Agent` von Playwright muss mit der des Servers übereinstimmen.

Mit der internen Option `_sharedBrowser` sehen alle Clients dieselben Kontexte und Seiten. Kontexte bleiben bestehen, wenn ihr Client geht. Routen laufen in der Reihenfolge, in der sich die Clients verbunden haben. Coverage, Tracing und `routeWebSocket` kann jeweils nur ein Client verwenden. Beim Trennen entfernt der Server Bindings und setzt eine pausierte Uhr fort. Downloads und `httpCredentials` bleiben beim Client, der den Kontext angelegt hat.

## Proxy

`launch()` und `launchPersistentContext()` legen den Proxy für alle Kontexte fest. `newContext()` und `newPage()` können ihn samt Zugangsdaten für den eigenen Kontext ersetzen.

```js
const browser = await firefox.launch({ proxy: { server: 'http://localhost:3128' } });
const context = await browser.newContext({
  proxy: { server: 'localhost:3129', bypass: '.intern.test, localhost', username: 'test', password: 'geheim' },
});
```

Unterstützt sind HTTP- und SOCKS-Proxys in allen drei Browsern. Ohne Schema gilt `http://`. Eine Anmeldung ist nur bei HTTP-Proxys möglich, bei SOCKS4 und SOCKS5 schlägt der Aufruf fehl. Anfragen an `localhost` laufen ebenfalls über den Proxy, außer `bypass` nennt eine Loopback-Adresse. Firefox verlangt bei SOCKS einen Port. Ist der Proxy nicht erreichbar, schlägt die Navigation fehl. Eine direkte Verbindung als Ersatz gibt es nicht.

`context.request` und `page.request` verwenden den Proxy des Kontexts, `request.newContext({ proxy })` einen eigenen. Diese Anfragen laufen auch bei `http://` über einen CONNECT-Tunnel oder SOCKS und benötigen `curl`. Jeder Eintrag in `bypass` gilt hier für die Domain und ihre Subdomains, auch nach einer Weiterleitung. Lehnt der Proxy den Tunnel ab, enthält die Antwort dessen Status und Header, aber keinen Inhalt.

WebKit unter Linux sendet die Proxy-Anmeldung nach der ersten Rückfrage des Proxys auch an direkt aufgerufene Hosts aus `bypass`. Das Verhalten stammt aus dem Browser. Unter macOS sendet der Client die Anmeldung in WebKit wie Playwright mit jeder Anfrage der Seiten, auch an direkt aufgerufene Hosts. Verwende ausschließlich Testdaten.

## Client-Zertifikate

`newContext()`, `newPage()`, `launchPersistentContext()`, `request.newContext()` und `use` im Test-Runner nehmen `clientCertificates` an. Zertifikat und Schlüssel kommen als PEM (`cert`/`key`) oder PKCS #12 (`pfx`), jeweils als Buffer oder über `certPath`, `keyPath` und `pfxPath`. Relative Pfade gelten ab dem Arbeitsverzeichnis. Fehlerhafte Dateien und Passwörter meldet bereits das Anlegen des Browserkontexts.

```js
const context = await browser.newContext({
  clientCertificates: [{ origin: 'https://localhost:8443', certPath: 'alice.pem', keyPath: 'alice.key' }],
});
```

Nur der exakt angegebene Ursprung erhält das Zertifikat, auch nach Weiterleitungen. Für die Seiten startet der Client je Kontext einen eigenen [SOCKS-Proxy](client-certificates.js) auf `127.0.0.1`, der die TLS-Verbindung zum Server selbst aufbaut. Er schließt mit dem Kontext. Ein angegebener `proxy` samt Anmeldung und `bypass` bleibt dahinter wirksam. Fehlt er, gelten `HTTPS_PROXY`, `ALL_PROXY` und `NO_PROXY`.

- Der Client prüft die Server dieses Kontexts anstelle des Browsers, mit den Zertifizierungsstellen von Node. Eigene Stellen lassen sich mit `NODE_EXTRA_CA_CERTS` ergänzen. Schlägt die Prüfung fehl, erhält der Server keine Anfrage und die Seite zeigt den Grund mit Status 503. Nur `ignoreHTTPSErrors: true` schaltet die Prüfung ab.
- `response.securityDetails()` und `response.serverAddr()` beschreiben den lokalen Proxy, nicht den Server. HTTP/3 steht nicht zur Verfügung.
- Chromium lehnt Service Worker auf HTTPS-Seiten in solchen Kontexten ab, wie bei `ignoreHTTPSErrors`.
- Solange der Kontext offen ist, kann jeder lokale Prozess den Port verwenden und sich damit beim Server ausweisen. Verwende nur Testzertifikate.
- Unter Linux kann WebKit 2413 beim Laden einer Seite hängen, wenn der Server ein optionales Clientzertifikat anfordert und der Browserkontext keine `clientCertificates` hat. Das tritt auch mit Playwright 1.66.1 auf.
- WebKit unter macOS kann lokale Verbindungen am Proxy vorbeiführen. Deshalb lehnt der Client dort Browserkontexte mit Clientzertifikaten ab. Verwende für diese Tests lokales Chromium oder Firefox.
- `launchPersistentContext()` lehnt die Option zusammen mit `--no-proxy-server` ab.

## HTTP und Browserkontexte

`request.get`, `post`, `put`, `patch`, `head`, `delete` und `fetch` unterstützen ein eigenes `AbortSignal` je Anfrage. Der Abbruch beendet eine laufende Übertragung und lässt parallele Aufrufe im selben Kontext weiterlaufen. Bei einer Multipart-Anfrage werden die bereits gelesenen Eingabestreams geschlossen.

`context.serviceWorkers()` gibt unter Chromium die laufenden Service Worker zurück. Sie können nach dem Schließen der letzten Seite weiterhin Konsolenmeldungen senden. `backgroundPages()` liefert wie die Referenz eine leere Liste.

`page.goto()`, `page.reload()`, `page.goBack()` und `page.goForward()` liefern die Antwort auf die Hauptanfrage oder `null`, etwa bei einem Sprung zu einem Anker oder am Ende des Verlaufs. Die aktuelle Adresse steht in `page.url()`. `urlAsync()` fragt die URL im Browser ab.

`page.setContent()` schreibt HTML in einer isolierten Skriptumgebung. Die Seite kann ihre eigenen Methoden überschreiben, ohne den Schreibvorgang des Treibers zu verändern. Erst die Ladeereignisse nach dem Öffnen des neuen Dokuments zählen. Ein abgelaufenes Zeitlimit gibt den Treiber frei. Beim nächsten Ersetzen desselben Dokuments werden dann noch ausstehende Ladevorgänge beendet. Ein Endlosskript auf der Seite selbst kann weiterhin das Schließen des betroffenen Tabs erfordern.

Bei `page.goto()` und `frame.goto()` setzt `{ referer: 'https://example.org/' }` den Referer der Dokumentanfrage. Für Bilder und Skripte gilt anschließend die Referrer Policy des Dokuments. Ein abweichender Wert in `page.setExtraHTTPHeaders()` führt zu einem Fehler. Für lokale Adressen wie `localhost:3000` ergänzt der Client ohne konfigurierte Basis-URL das Schema `http://`.

Diese Methoden sowie `page.setContent()`, `page.waitForURL()` und `page.waitForNavigation()` warten standardmäßig auf `load`. Mit `{ waitUntil: 'commit' }` lässt sich das neue Dokument bereits nach dem Navigationswechsel nutzen. Weitere Wartezustände sind `domcontentloaded` und `networkidle`. `await page.waitForLoadState('load')` wartet anschließend auf das vollständige Laden. Das Zeitlimit `timeout` wird in Millisekunden angegeben. Bei `0` entfällt das Zeitlimit des Clients. `context.setDefaultNavigationTimeout()` setzt die Vorgabe im Kontext. Eigene Fristen einer Seite haben Vorrang. Mit `setDefaultNavigationTimeout(undefined)` entfernst du diese Vorgabe wieder. Eine ausstehende Serverantwort blockiert in Chromium keine weiteren Befehle.

Bei `page.waitForURL()` zählt auch eine kurz sichtbare Adresse, die der Router während des Wartens direkt wieder ersetzt. Der Aufruf berücksichtigt die aktuelle Adresse und danach eintreffende Navigationen im Hauptframe. Eine vor dem Aufruf bereits ersetzte Adresse zählt nicht.

Mit `baseURL` im Browserkontext beziehen sich relative URLs in `goto()`, `page.frame({url})`, `waitForURL()`, `waitForNavigation()`, `waitForRequest()`, `waitForResponse()` und `route()` auf diese Basis, auch nach einem Seitenwechsel. Bei `baseURL: 'https://example.org/app/'` entspricht `'./save'` dem Pfad `/app/save`. Glob-Muster mit führendem `*` bleiben unabhängig von der Basis. `expect(page).toHaveURL('./save')` vergleicht die aufgelöste Adresse als Zeichenkette.

```js
await page.route('**/save', route => route.fulfill({ status: 201, json: { saved: true } }));
const [response] = await Promise.all([
  page.waitForResponse('**/save'),
  page.getByRole('button', { name: 'Speichern' }).click(),
]);
console.log(response.status(), await response.json());
```

Mit `context.route()` gelten Regeln für bestehende und neue Seiten des Kontexts. Zuerst laufen die Regeln der Seite, dann die des Kontexts, jeweils mit der neuesten passenden Regel zuerst. `{ times: 1 }` zählt bei einer Kontextregel über alle Seiten hinweg. `unroute(pattern, handler?)` und `unrouteAll()` entfernen nur Regeln der jeweiligen Seite oder des jeweiligen Kontexts.

Bei aktiver Anfragebehandlung bricht der Client Aufrufe von `/favicon.ico` ab, bevor sie den Server erreichen. Bei `click({ noWaitAfter: true })` kann der Handler eine Formularanfrage festhalten und sie nach dem Klick mit `route.continue()`, `route.fulfill()` oder `route.abort()` abschließen.

`route.fetch()` ruft die Ressource über den HTTP-Client des Kontexts ab. Mit `await route.fulfill({ response, body })` lässt sich der Inhalt der Antwort ersetzen. `fallback()` gibt die Anfrage mit optionalen Änderungen an die nächste Route weiter. `continue()` sendet sie an den Server, `abort()` bricht sie ab. `waitForRequest()` und `waitForResponse()` akzeptieren auch reguläre Ausdrücke, Prädikate, ein Zeitlimit und ein Abbruchsignal.

Mit `await request.tracing.start({ snapshots: true })` und `await request.tracing.stop({ path: 'requests.zip' })` zeichnest du HTTP-Aufrufe und Netzwerkdaten eines Request-Kontexts auf. Ohne `snapshots` enthält das Archiv die Aufrufe ohne Netzwerkinhalte. Eine explizite HAR-Aufzeichnung und dieser Trace können im selben Request-Kontext nur nacheinander laufen.

`page.request` und `context.request` verwenden dieselbe HTTP-Schnittstelle. Vor einem Aufruf liest sie die Cookies des Kontexts und überträgt anschließend Änderungen zurück. Gleichzeitig laufende Anfragen haben keine gemeinsame Transaktion. `httpCredentials` und `setHTTPCredentials` gelten nur für diese Schnittstelle, nicht für die Navigation von Seiten. `dispose()` und das Schließen des Kontexts brechen laufende Anfragen ab.

### HAR aufzeichnen und wiedergeben

```js
const context = await browser.newContext({ recordHar: { path: 'shop.har', urlFilter: '**/api/**' } });
// Seiten benutzen
await context.close();

await page.routeFromHAR('shop.har', { url: '**/api/**', notFound: 'fallback' });
```

Für das Ablaufdatum eines Cookies in einer vollständigen HAR-Aufzeichnung hat ein gültiges `Max-Age` Vorrang vor `Expires`, unabhängig von der Reihenfolge im Header.

`recordHar` schreibt die Datei bei `context.close()`. `browser.close()` allein speichert sie nicht. `content` legt fest, ob Inhalte eingebettet (`embed`), als eigene Dateien abgelegt (`attach`) oder ausgelassen werden (`omit`). Bei `.zip` ist `attach` voreingestellt. `mode: 'minimal'` beschränkt die Aufzeichnung auf die Angaben für die Wiedergabe. Mit `routeFromHAR(har, { update: true })` nimmt die Seite oder der Kontext die Datei neu auf.

Die Wiedergabe vergleicht Methode, URL und bei `POST` den Inhalt. Unter mehreren Treffern gewinnt der Eintrag mit den meisten gleichen Headern. Weiterleitungen werden aufgelöst, bei Navigationen erhält das Dokument die Zieladresse. Ohne Treffer bricht `notFound: 'abort'` die Anfrage ab, `'fallback'` gibt sie an die nächste Route oder den Server weiter. Eine Anfrage, die ohne Antwort aufgezeichnet wurde, bleibt offen. Beschädigte Einträge gelten als nicht gefunden und lösen eine Warnung aus.

Mit `await context.tracing.startHar(path, options)` startest du eine Aufzeichnung für die Seiten eines offenen Kontexts. `await context.tracing.stopHar()` speichert die Datei, während der Kontext geöffnet bleibt. Separate Anfragen von `context.request` werden dabei noch nicht erfasst.

API-Anfragen ohne Seite zeichnet `request.tracing.startHar(path, { content, mode, urlFilter })` auf, gespeichert wird bei `stopHar()`. Das gilt für `request.newContext()` und `context.request`. Seitenanfragen fehlen darin. Während der Aufzeichnung folgt der Client Weiterleitungen selbst. Die gesendeten Header sind nach den Regeln des Treibers rekonstruiert, nicht mitgeschnitten.

HAR-Dateien enthalten Cookies und Antworten im Klartext und gehören nur mit Testdaten in Git. Neue Dateien sind nur für den eigenen Benutzer lesbar. Symbolische Links am Zielpfad werden abgelehnt. Bei der Wiedergabe dürfen angehängte Dateien das Verzeichnis der HAR-Datei nicht verlassen, auch nicht über Links. Entpackt sind 256 MiB für die HAR-Datei eines Archivs und 64 MiB je Anhang zulässig. ZIP64 fehlt, und eine Antwort darf höchstens 11 MB groß sein.

Bei WebSockets zeichnet der Client die vom Browser gemeldeten Handshake-Header, den Status und die Nachrichten mit Zeitstempeln auf. In einem vollständigen HAR schätzt er die Übertragungsgröße aus Antwort-Headern und empfangenen Frames. Mit `PLAYWRIGHT_HAR_NO_WEBSOCKET_FRAMES=1` entfallen die Nachrichten. Vollständig simulierte Verbindungen erzeugen keinen Eintrag.

Werte, die der Treiber nicht liefert, sind `-1`, leer oder fehlen:

- `timings.send` ist immer `-1`. Die Sendezeit steckt in `wait`. `dns`, `connect` und `ssl` sind ohne neue Verbindung `-1`.
- Ohne Antwort ist `httpVersion` leer und der Status `-1`.
- Größen ohne Angabe des Browsers sind `-1`. `content.compression` fehlt, wenn sich der Inhalt nicht lesen ließ.
- Anfragen von `context.request` und von Service Workern werden nicht aufgezeichnet.

## Screenshots und Bildvergleiche

`page.screenshot()` und `locator.screenshot()` können auf Schriftarten und stabile Elemente warten, während andere Seitenbefehle weiterlaufen. Je Seite wird nur ein Bild zurzeit aufgenommen. Auf macOS benötigt WebKit für WebP den Encoder `cwebp` aus `brew install webp`. PNG und JPEG erzeugt der Browser direkt.

`toHaveScreenshot()` bildet den Dateinamen aus Testtitel, laufender Nummer und Projekt. Du kannst einen eigenen Namen angeben. `toMatchSnapshot()` vergleicht bei PNG die Pixel. `threshold`, `maxDiffPixels` und `maxDiffPixelRatio` steuern die Toleranz. JPEG und WebP dekodiert der Client dafür mit dem gepinnten `playwright-core`, das in einem Quellcode-Checkout `./pw install` installiert. Das Differenzbild ist immer ein PNG, behält aber wie bei Playwright die Dateiendung der Vorlage. Andere Binärdateien vergleicht der Client byteweise. Playwrights interne Option `_comparator` wählt je Aufruf oder in der Projektkonfiguration zwischen `pixelmatch` und `ssim-cie94`. `ssim-cie94` ignoriert `threshold` und lässt kaum sichtbare Farbunterschiede sowie Kantenglättung zu.

Mit `await page.screencast.showActions({ duration: 500 })` blendest du vor Aktionen wie Klicks eine Beschriftung ein. Die Dauer in Millisekunden zählt zum Zeitlimit der Aktion. `await page.screencast.hideActions()` beendet die Anzeige.

`page.screencast.showOverlay(html, { duration })` blendet HTML über der Seite ein, auch über Dialogen und Popovern. Das Overlay bleibt bei Navigationen erhalten, bis du `dispose()` am Rückgabewert aufrufst. Skripte und Event-Attribute werden entfernt. `hideOverlays()` und `showOverlays()` schalten alle Overlays um. `page.screenshot()` nimmt sichtbare Overlays mit auf, `toHaveScreenshot()` blendet sie während des Vergleichs aus.

## Assertions

Mit `DEBUG=pw:api` schreibt der Client beim Start einer Assertion den Namen des Matchers auf die Standardfehlerausgabe. Argumente und eigene Fehlermeldungen bleiben in dieser Debug-Zeile außen vor.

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

Der ARIA-Vergleich auf einer Seite beginnt bei `body`. Die Vorlagen unterstützen eingerückte Rollenlisten, Text, reguläre Ausdrücke, Zustände und die Modi `contain`, `equal` und `deep-equal`. Der Parser deckt einen Teil von YAML ab. `toMatchAriaSnapshot({ name: 'liste.aria.yml' })` liest die Vorlage aus einer Datei. Ohne Namen entsteht er aus Testtitel und laufender Nummer. Für diese Dateien gelten dieselben Aktualisierungsmodi wie für andere Snapshots. `expect.toMatchAriaSnapshot` in der Konfiguration legt mit `pathTemplate` den Pfad und mit `children` den Vergleichsmodus der obersten Ebene fest. Vorlagen im Quelltext ändert `./pw test` nicht. `page.addLocatorHandler(locator, handler, { times, noWaitAfter })` prüft vor wiederholbaren Assertions und vor unterstützten Aktionen wie Klicks, Ausfüllen und Ankreuzen, ob ein störendes Element sichtbar ist. Standardmäßig wartet die Assertion anschließend auf das Ausblenden des Auslösers. `removeLocatorHandler(locator)` entfernt die Registrierung. Das Zeitlimit der auslösenden Aktion gilt auch für den Handler.

Beide Vergleiche verwenden `test.info().snapshotPath(name)`. Für `seite.png` ist das standardmäßig `<Spec-Datei>-snapshots/seite-<Projekt>-<Plattform>.png`, ohne Konfiguration steht dort der Browsername. Mit `test.info().snapshotSuffix` kannst du die Plattformangabe ändern. Fehlt diese Datei, sucht der Runner zuerst nach `seite-<Projekt>.png` und dann nach `seite.png`. Eine eigene [Pfadvorlage](../runner/README.md#snapshots) schaltet diese Suche ab.

Beim ersten Lauf mit `./pw test` schreibt der Runner fehlende Vorlagen und lässt den Test fehlschlagen, damit du sie prüfst. Der Test läuft dabei bis zum Ende, wird aber nicht wiederholt. Mit `-u` übernimmst du Änderungen. Direkte Aufrufe von `runner/runner` schreiben keine Vorlagen.

`toHaveScreenshot('seite.png')` akzeptiert sofort eine passende Aufnahme. Sonst nimmt der Client die Seite erneut auf, bis zwei Bilder übereinstimmen oder die Frist abläuft. CSS-Animationen sind dabei angehalten und der Textcursor ist ausgeblendet. `stylePath` lädt zusätzliche CSS-Dateien für die Aufnahme. Unterstützt sind nicht verschachtelte 8-Bit-PNGs in Graustufen, RGB und RGBA bis 32 Millionen Pixel. Bei Abweichungen liegen Vorlage, Aufnahme und Differenzbild im Ausgabeordner des Testversuchs. Unterschiedlich große Bilder schlagen immer fehl. `maxDiffPixels` und `maxDiffPixelRatio` begrenzen die zulässigen Abweichungen. Bei zwei Grenzen gilt die strengere. Namen mit `.webp` vergleichen und schreiben WebP-Dateien. `type: 'webp'` unter `expect.toHaveScreenshot` in der Projektkonfiguration wählt dieses Format für unbenannte Aufnahmen. Ein `signal` bricht das Warten ab. Fehlermeldungen enthalten ein Protokoll der Aufnahmen.

`expect(text).toMatchSnapshot('name.txt')` und `expect(buffer).toMatchSnapshot(['daten', 'inhalt.bin'])` vergleichen auch Text und andere Dateien. Der Vergleich ignoriert bei Text einen abschließenden Zeilenumbruch und vergleicht Buffer bytegenau. Bei PNG, JPEG und WebP zählen die Pixel. In einem einzelnen Namen ersetzt der Client Sonderzeichen durch Bindestriche. Unterordner gibst du als Array an.

## Verbindungen, Sprache und Zeitzone

`browser.newContext({ offline: true })` startet die Seiten ohne Netzwerk. `await context.setOffline(false)` schaltet die Verbindung wieder ein. Das gilt auch für weitere Tabs und Popups im selben Kontext. Die separate HTTP-Fixture im Runner läuft außerhalb dieses Browser-Netzwerks.

`locale`, `timezoneId` und `userAgent` lassen sich pro Kontext setzen. Das betrifft zum Beispiel die Formatierung von Datum und Zahlen im Dokument. Worker übernehmen nicht in jedem Browser alle Einstellungen. Ein eigener User-Agent allein bildet kein vollständiges Gerät nach.

`devices` enthält die Gerätedaten aus Playwright 1.66.1. `browser.newContext({ ...devices['iPhone 14'] })` setzt User-Agent, Viewport, Bildschirmgröße, Pixeldichte, mobile Darstellung und Touch. In `test.use()` funktionieren dieselben Optionen. Ohne Angabe ist der Viewport 1280 × 720 groß, `viewport: null` behält die Größe des Browserfensters. `page.setViewportSize()` ändert Viewport und Bildschirm und bei mobilen Kontexten in Chromium und WebKit auch die Ausrichtung. Chromium leitet die Client Hints aus dem User-Agent ab. Firefox hat keine vollständige mobile Darstellung. In mobilen WebKit-Kontexten gibt es kein Mausrad.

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

## Leistung in Chromium aufzeichnen

Mit der Option `logger` bei `launch()`, `launchPersistentContext()`, `connectOverCDP()`, `newContext()` und `newPage()` meldet der Client Start und Ausgang der wichtigsten API-Aufrufe, etwa `=> page.click started` und `<= page.click succeeded`, als `api` mit der Stufe `info`. Ein Logger am Kontext ersetzt den des Browsers. Die Meldungen enthalten weder Argumente noch Ergebnisse oder Fehlertexte, `args` bleibt leer. Fehler des Loggers ändern den Ausgang eines Aufrufs nicht. Protokolliert werden nur Methoden von Browser, Kontext und Seite. Aufrufe über Frames und Locators erscheinen unter der Seitenmethode, an die sie weitergereicht werden, oder gar nicht. Protokoll- und Browsermeldungen fehlen.

`browser.startTracing(page, options)` startet eine Aufzeichnung für die Chrome DevTools. Übergib `undefined` als erstes Argument für den ganzen Browser. Pro Browser ist eine Aufzeichnung gleichzeitig möglich. `stopTracing()` liefert einen Buffer und speichert bei angegebenem Pfad dieselben Daten als JSON-Datei. Der Treiber begrenzt die gelesenen Protokolldaten auf 64 MiB. Aufzeichnungen können URLs, Seiteninhalte und Screenshots enthalten.

```js
await browser.startTracing(page, { screenshots: true, path: 'artifacts/timeline.json' });
try {
  await page.goto('http://127.0.0.1:3000/');
} finally {
  await browser.stopTracing();
}
```

Über `categories` kannst du die Ereignisse einschränken, etwa auf `['blink.user_timing']` für eigene Zeitmarken. Für ein Playwright-Trace-Archiv gibt es separat `context.tracing`.

Mit `context.tracing.start({ snapshots: true })` erfasst Chromium auch lesbare Unterframes, Änderungen an Stylesheets und die Klickposition. Bei isolierten Unterframes nutzt der Treiber bereits bekannte Chromium-Ausführungskontexte derselben Seite. Fehlt der Kontext oder läuft die Frist ab, bleibt der Unterframe leer. Im Archiv können unveränderte DOM-Knoten auf eine vorherige Aufnahme desselben Frames verweisen. Jeder Trace-Abschnitt beginnt mit einem eigenen vollständigen DOM. Der Trace kann Bilddaten aus lokalen Blob-URLs enthalten. Für die Aufzeichnung nach `setContent` gilt der angeforderte Ladezustand.

Bei `screenshots: true` erzeugt Firefox JPEG-Vorschaubilder für den Filmstreifen. Der Treiber verkleinert größere Bilder in einer isolierten Ausführungsumgebung auf eine maximale Kantenlänge von 800 Pixeln. Ist die Verkleinerung nicht möglich, bleibt die Originalgröße erhalten. Separate Aktionsbilder bleiben im PNG-Format.

Der Treiber maskiert Werte von `fill`, `press` und Tastatureingaben in Trace-Parametern standardmäßig mit `[redacted]`. In DOM-Snapshots maskiert er außerdem Eingaben in `input` und `textarea`, wenn der aktuelle Wert vom HTML-Standardwert abweicht. Für Testdaten lässt sich die Aufzeichnung mit `BLOOD_TRACE_INPUTS=1` einschalten. Das verwendet auch der lokale Vergleich mit den Originaltests. Passwortfelder und nicht prüfbare Eingabefelder bleiben in den Parametern maskiert. Schritttitel, Screenshots und Netzwerkdaten können weiterhin Eingaben enthalten. Verwende für Aufzeichnungen nur synthetische Testdaten.

Mit `BLOOD_TRACE_EVALUATIONS=1` speichert der Treiber zusätzlich den Funktionscode, Argumente und Ergebnisse von `page.evaluate()` im Trace. Diese Option ist standardmäßig aus und von `BLOOD_TRACE_INPUTS` unabhängig. Aktiviere sie nur für kontrollierte Testseiten ohne persönliche Daten oder Zugangsdaten.

Mit `context.tracing.start({ _coverage: true })` sammelt der Client die Istanbul-Zähler aus `window.__coverage__` pro Kontext und Trace-Abschnitt. Bereits gelesene Zähler werden zurückgesetzt. Beim Verlassen eines Dokuments puffert die Testseite Daten unter `__pwCoverage.` im lokalen Speicher. Nutze dafür isolierte Testkontexte. Gespeicherte Abschnitte mit Daten enthalten die Datei `trace.coverage`.

## Codeabdeckung und CDP

In Chromium misst `page.coverage`, welche Skripte und CSS-Regeln eine Seite verwendet.

```js
await page.coverage.startJSCoverage();
await page.goto('http://127.0.0.1:8080/');
const entries = await page.coverage.stopJSCoverage();
```

`startCSSCoverage()` und `stopCSSCoverage()` arbeiten entsprechend. Eine Navigation verwirft bisherige Einträge, außer mit `resetOnNavigation: false`. Skripte ohne Adresse erscheinen nur mit `reportAnonymousScripts: true`. Skripte und Stylesheets in Frames mit eigenem Renderer sind nicht enthalten.

`context.newCDPSession(page)` und `browser.newBrowserCDPSession()` öffnen eine eigene Protokollsitzung zum gestarteten Browser. `send(method, params, { timeout, signal })` wartet ohne Zeitangabe unbegrenzt. Ereignisse kommen unter ihrem Protokollnamen und gesammelt unter `event` an. Mit der Seite endet auch ihre Sitzung und meldet `close`. Eine bereits verbundene CDP-Sitzung kann einen offenen Dialog mit `Page.handleJavaScriptDialog` beantworten. Das Ereignis `dialogclosed` liefert dasselbe Dialogobjekt wie `dialog`. Ein Frame benötigt dafür einen eigenen Renderer. Firefox und WebKit lehnen diese Aufrufe ab.

## WebMCP

`page.webmcp` und `frame.webmcp` listen die Werkzeuge auf, die ein Frame über die experimentelle Browserschnittstelle WebMCP anmeldet, und rufen sie auf. Dafür muss Chromium mit `--enable-features=WebMCP` gestartet sein. Firefox und WebKit lehnen die Aufrufe ab.

```js
const browser = await chromium.launch({ args: ['--enable-features=WebMCP'] });
const page = await browser.newPage();
await page.goto('http://127.0.0.1:8080/');
const tools = await page.webmcp.tools();
const result = await page.webmcp.callTool('add', { a: 2, b: 40 }, { timeout: 5000 });
```

Namen, Beschreibungen, Schemas und Ergebnisse stammen von der Seite und sind nicht vertrauenswürdig. Der Client ruft ein Werkzeug nur bei einem ausdrücklichen `callTool()` auf. Ein Timeout beendet das Warten, nicht das Werkzeug selbst. Die Aufrufe laufen im Hauptkontext der Seite und benötigen deren globales `JSON`.

## Aufzeichnung und Locator-Auswahl

`./pw codegen --target=python -o test.py http://127.0.0.1:8080` zeichnet Aktionen auf und schreibt Quelltext. `--target` kennt JavaScript, Python, Java, C# und JSONL. `page.pickLocator()` liefert den Locator des angeklickten Elements, `page.cancelPickLocator()` bricht ab. `page.pause()` wartet bis zum Fortsetzen im Inspector oder bis `playwright.resume()` in der Seite.

Das Locator-Feld im Inspector liest Ausdrücke in der gewählten Sprache (JavaScript, Python, Java oder C#). Es unterstützt reguläre Ausdrücke, verschachtelte Filter und Frame-Locators. Die Eingabe wird nicht als Programm ausgeführt.

Bei aktivem Recorder stehen die Konsolenfunktionen `playwright.selector(element)` und `playwright.$(selector)` bereits während der Aufnahme zur Verfügung. Ein vorhandenes `window.playwright` bleibt erhalten. Bei mehrdeutigen Treffern verwendet die Diagnose das aktuelle Attribut aus `selectors.setTestIdAttribute()`. Ein Wechsel des Attributs erhält die Referenzen der letzten ARIA-Aufnahme.

Codegen startet Browser ohne Fenster und lässt sich daher nur automatisiert bedienen. Der Inspector von `page.pause()` öffnet sich sichtbar, wenn der untersuchte Browser mit `headless: false` läuft. Aufgezeichnet werden die Hauptseite und Frames desselben Ursprungs. Das Aufzeichnungsskript läuft im Kontext der Seite, die Meldungen fälschen kann. Der Recorder nimmt nur bekannte Aktionen mit einfachen Daten an. Prüfen Sie erzeugten Code vor der Ausführung. Mit `--device "Pixel 2"` wählst du ein Geräteprofil. Einzelne Optionen wie `--lang de-DE` können die Vorgaben überschreiben. `--http-credentials` schreibt Benutzername und Passwort in den Quelltext. Verwende ausschließlich Testdaten. Mit `--save-har session.har` zeichnet Codegen Netzwerkanfragen auf und schreibt beim Beenden mit `exit` das Archiv. Optional begrenzt `--save-har-glob "**/*.js"` die Aufzeichnung auf passende URLs. Der generierte Code lädt das Archiv vor der ersten Navigation. HAR-Dateien können vertrauliche Daten enthalten. Für `--target=csharp` unterstützt Codegen auch `--proxy-server URL`. Browserkanäle werden noch nicht unterstützt. Einzelschritte, Quelltextansicht und Aktionsprotokoll fehlen in `page.pause()`.

## Grenzen

- Hält eine CDP-Sitzung die Seite an, etwa über `Debugger.pause` oder eine `debugger`-Anweisung, blockiert ein gleichzeitiger Seitenaufruf die Verbindung. Ein `Debugger.resume` aus derselben Sitzung wird erst danach gesendet.
- Der Treiber verarbeitet Befehle pro Browser nacheinander. Längere DOM-Prüfungen geben die Verbindung zwischen Versuchen frei. `waitForNavigation()` beobachtet die Hauptseite. Bei Hintergrundanfragen liest der Client die Ereignisse regelmäßig aus der Browserverbindung.
- In Chromium können Route-Callbacks auf Seitenaktionen warten, Daten aus dem DOM lesen und eine Anfrage bis zum Schließen der Seite offenhalten. Bei Befehlen, die die Browserverbindung synchron belegen, bleibt die Antwortfrist von fünf Sekunden bestehen. Dort sind im Callback nur Änderungen an Regeln, Cookie-Zugriffe und der HTTP-Client möglich.
- `inputValue({timeout})`, `textContent({timeout})` und `getAttribute(name, {timeout})` am Locator warten auch während eines Dokumentwechsels auf ein angehängtes Element. Der Timeout gilt in Millisekunden. `fill()` löst bei direkt gesetzten Datums- und Zeitfeldern auch bei einer eigenen Wertverwaltung der Anwendung die Eingabe- und Änderungsereignisse aus.
- `evaluate` unterstützt einen Parameter mit verschachtelten Werten und JSHandles. Die Handles sind an ihr Dokument gebunden. Bei einem Dokumentwechsel können laufende Auswertungen abbrechen. Frames anderer Herkunft unterstützen ausgewählte Aktionen und ARIA-Snapshots. Verschachtelte Frames anderer Herkunft, transformierte Screenshot-Ausschnitte und Referenzen über Prozessgrenzen hinweg sind nur teilweise abgedeckt.
- Freigegebene Funktionen lassen sich auch in Frames anderer Herkunft aufrufen. Popups bekommen Registrierungen des Kontexts. Die Initialisierung eines Popups kann mit dem ersten Seitenskript konkurrieren.
- Die JS-Dateien sind eine Bindung für TypeScript und die Laufzeit für Test-Callbacks. Die Browserprotokolle, Eingabesteuerung, Prozessverwaltung und Testplanung laufen in Blood. Die DOM-Prüfungen laufen als JavaScript im Tab.

`./pw verify` prüft die Bindung mit einem simulierten Treiber und mit drei echten Browsern. Eine TS-Spec mit dem Standardimport steht in [guest.spec.ts](../examples/guest.spec.ts).

### Electron im Testprojekt

`_electron.launch({args: [appPath]})` aus dem Testmodul startet eine lokal
installierte Electron-App mit einem temporären Profil. Gib nur vertrauenswürdige
App-Pfade an. Der Adapter akzeptiert keine zusätzlichen Schalter in `args`.
`firstWindow()` liefert die erste Seite. Rufe `await app.close()` auch im
Fehlerfall auf, damit der Testlauf eine aktive Aufzeichnung abschließen kann.
