import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';

export class Download {
  #page;
  #data;
  #deletion;

  constructor(page, data) {
    this.#page = page;
    this.#data = data;
  }

  page() { return this.#page; }
  url() { return this.#data.url; }
  suggestedFilename() { return this.#data.filename; }

  async #command(method, value = '') {
    // The transfer belongs to the context and may outlive its originating tab.
    const context = this.#page.context();
    const driver = context._driver;
    for (;;) {
      const result = await driver.run(() => {
        if (context.isClosed()) throw Error('Target page, context or browser has been closed');
        return driver.send('download.' + method, {context:context._id, selector:this.#data.id, value});
      });
      if (result !== '') return result;
      await setImmediate();
    }
  }

  async path() {
    if (this.#page.context().browser()._remote)
      throw Error('Path is not available when connecting remotely. Use saveAs() to save a local copy.');
    return this.#command('path');
  }
  async failure() { return JSON.parse(await this.#command('failure')) || null; }
  async cancel() { await this.#command('cancel'); }
  async saveAs(path) { await this.#command('saveAs', resolve(path)); }
  async delete() { await (this.#deletion ??= this.#command('delete')); }
  async createReadStream() {
    const file = await open(await this.#command('path'), 'r');
    return file.createReadStream();
  }
}
