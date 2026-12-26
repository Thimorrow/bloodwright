import { writeFile } from 'node:fs/promises';

export const monotonicTime = () => performance.now();

export async function raceAgainstDeadline(callback, deadline) {
  let timer;
  try {
    const work = Promise.resolve(callback()).then(result => ({result, timedOut:false}));
    if (!deadline) return await work;
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => resolve({timedOut:true}), Math.max(0, deadline - monotonicTime()));
    });
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export class SerializedFS {
  #tail = Promise.resolve();
  #errors = [];

  writeFile(path, data, skipIfExists = false) {
    const errors = this.#errors;
    this.#tail = this.#tail.then(async () => {
      try {
        await writeFile(path, data, {flag:skipIfExists ? 'wx' : 'w'});
      } catch (error) {
        if (!skipIfExists || error.code !== 'EEXIST') errors.push(error);
      }
    });
  }

  async sync() {
    const errors = this.#errors;
    this.#errors = [];
    await this.#tail;
    if (errors.length) throw errors[0];
  }
}
