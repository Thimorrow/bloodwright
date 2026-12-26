import type { Readable } from 'node:stream';
import type { Page } from './index.js';

export interface Download {
  page(): Page;
  url(): string;
  suggestedFilename(): string;
  path(): Promise<string>;
  failure(): Promise<string | null>;
  saveAs(path: string): Promise<void>;
  createReadStream(): Promise<Readable>;
  cancel(): Promise<void>;
  delete(): Promise<void>;
}
