// The extension fixture and its clients share one host. Keep endpoint ownership
// local to that host and use the Blood browser for every page and input action.
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { WebSocketServer } from './reference-ws.mjs';
import { test } from './reference-test.mjs';
import { chromium } from '../client/index.js';
import { splitSelector } from '../client/recorder/locators.js';
import { Recorder } from '../client/recorder/index.js';
import { locatorOrSelector } from '../client/recorder/parse-locator.js';
export { expect } from './reference-test.mjs';

const servers = new Map();
export const utils = {createGuid:randomUUID};
function lookup(endpoint) {
  const controller = servers.get(endpoint);
  if (!controller) throw Error('Unknown debug controller endpoint');
  return controller;
}

// Resolve frame owners against the live documents before passing each local
// selector to the driver's highlight API.
function enableFrameHighlights(page) {
  const highlight = page._highlight.bind(page);
  page._highlight = async (frame, selector, visible, style) => {
    if (!selector) return highlight(frame, selector, visible, style);
    const parts = splitSelector(selector);
    const boundary = parts.indexOf('internal:control=enter-frame');
    if (boundary < 0) return highlight(frame, selector, visible, style);
    for (const handle of await frame.$$(parts.slice(0, boundary).join(' >> '))) {
      try {
        const child = await handle.contentFrame();
        if (child) await page._highlight(child, parts.slice(boundary + 1).join(' >> '), visible, style);
      } finally { await handle.dispose(); }
    }
  };
}

class Controller extends EventEmitter {
  contexts = new Set();
  mode = {mode:'none'};
  reporting = false;

  report() {
    if (!this.reporting) return;
    const pageCount = [...this.contexts].reduce((n, context) => n + context.pages().length, 0);
    this.emit('stateChanged', {pageCount});
  }

  async setReportStateChanged({enabled}) { this.reporting = enabled; }

  async attach(context) {
    this.contexts.add(context);
    context.on('page', page => {
      enableFrameHighlights(page);
      // Chromium can acknowledge mouse-up before forwarding its binding.
      const click = page.click.bind(page);
      page.click = async (...args) => {
        const result = await click(...args);
        if (this.mode.mode === 'inspecting' && !page.isClosed())
          await page.evaluate(() => window[Symbol.for('blood.recorder')]?.pendingPick);
        return result;
      };
    });
    context.once('close', () => this.contexts.delete(context));
    for (const event of ['page', 'pageclose']) context.on(event, () => this.report());
    if (this.mode.mode !== 'none') await context.newPage();
    await this.configure(context, true);
  }

  async setRecorderMode(options) {
    this.mode = options;
    for (const context of this.contexts) await this.configure(context, false);
  }

  async configure(context, initial) {
    const recorder = Recorder.for(context);
    if (recorder.isShowing()) await recorder.stop();
    if (this.mode.mode === 'none') return;
    const {mode, testIdAttributeName, generateAutoExpect} = this.mode;
    await recorder.show({
      mode, window:false, language:this.language, testIdAttributeName, generateAutoExpect,
      recordInitialNavigation:initial,
      onInspect:event => this.emit('inspectRequested', event),
      onSource: (text, {actions, header, footer}) => {
        if (mode !== 'recording') return;
        this.emit('sourceChanged', {header, footer, actions, text});
      },
    });
  }

  async hideHighlight() {
    for (const context of this.contexts)
      for (const page of context.pages()) await page.hideHighlight();
  }

  async highlight({selector, ariaTemplate}) {
    await this.hideHighlight();
    let query;
    if (ariaTemplate !== undefined) {
      // Validation also applies before a client has opened a browser.
      const temporary = this.contexts.size ? undefined : await chromium.launch();
      try {
        const driver = (temporary ?? this.contexts.values().next().value)._driver;
        query = 'aria-template=' + await driver.run(() => driver.send('recorder.ariaTemplate', {value:ariaTemplate}));
      } finally { await temporary?.close(); }
    } else {
      query = locatorOrSelector(selector, 'javascript', this.mode.testIdAttributeName || 'data-testid');
    }
    const explicit = splitSelector(query).includes('internal:control=enter-frame');
    for (const context of this.contexts) {
      for (const page of context.pages()) {
        for (const frame of explicit ? [page.mainFrame()] : page.frames())
          await frame.locator(query).highlight();
      }
    }
  }
}

// The upstream Backend uses the actual channel over a private loopback socket.
// Browser handles stay local, as for the inspector fixture.
export const remote = {PlaywrightServer:class {
  constructor({path}) { this.path = path; }
  async listen() {
    const controller = new Controller();
    const server = this.server = new WebSocketServer({
      host:'127.0.0.1', port:0, path:this.path, maxPayload:1 << 20,
      verifyClient:({origin, req}) => !origin && req.url === this.path + '?debug-controller',
    });
    server.on('connection', socket => {
      const send = message => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
      };
      for (const method of ['sourceChanged','stateChanged','inspectRequested']) {
        const listener = params => send({method, params});
        controller.on(method, listener);
        socket.once('close', () => controller.off(method, listener));
      }
      socket.on('error', () => socket.terminate());
      socket.on('message', async data => {
        let id;
        try {
          const message = JSON.parse(data);
          id = message.id;
          const {method, params} = message;
          if (method === 'initialize') controller.language = params.codegenId;
          else if (['setReportStateChanged','setRecorderMode','highlight','hideHighlight'].includes(method))
            await controller[method](params);
          else throw Error('Unsupported controller command');
          send({id, result:{}});
        } catch (error) {
          send({id, error:{error:{message:error.message, stack:error.stack}}});
        }
      });
    });
    await once(server, 'listening');
    this.endpoint = 'ws://127.0.0.1:' + server.address().port + this.path;
    servers.set(this.endpoint, controller);
    return this.endpoint;
  }
  async close() {
    servers.delete(this.endpoint);
    for (const socket of this.server.clients) socket.terminate();
    await new Promise(resolve => this.server.close(resolve));
  }
}};

export const playwrightTest = test.extend({
  browserType:[async ({browserType}, use) => {
    await use({
      _playwright:{_defaultLaunchOptions:{}},
      async connect(endpoint, {launchOptions}) {
        const controller = lookup(endpoint);
        const browser = await browserType.launch(launchOptions);
        let context, retained;
        // A reused connection keeps the first page addressable through its
        // previous client handle. Replace the underlying storage partition.
        const first = {current:null};
        browser._disconnectFromReusedContext = async () => {
          retained = context.pages()[0];
          await context.close();
        };
        browser._newContextForReuse = async () => {
          context = await browser.newContext();
          await controller.attach(context);
          if (retained) first.current = context.pages()[0] ?? await context.newPage();
          const newPage = context.newPage.bind(context);
          context.newPage = async () => {
            const page = await newPage();
            if (context.pages()[0] !== page) return page;
            first.current = page;
            return new Proxy(page, {
              get(_, key) {
                const value = first.current[key];
                return typeof value === 'function' ? value.bind(first.current) : value;
              },
            });
          };
          return context;
        };
        return browser;
      },
    });
  }, {scope:'worker'}],
});
