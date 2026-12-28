import type { Buffer } from 'node:buffer';
import type { ElementHandle } from './handles.js';
import type { Page } from './index.js';

export interface FilePayload {
  name: string;
  mimeType?: string;
  buffer: Buffer | Uint8Array | ArrayBuffer;
  lastModifiedMs?: number;
}

export type InputFiles = string | FilePayload | ReadonlyArray<string> | ReadonlyArray<FilePayload>;

export interface SetInputFilesOptions {
  timeout?: number;
}

export interface FileChooserEventInfo {
  backendNodeId?: number;
  objectId?: string;
  chooserRef?: string;
  selector?: string;
  mode?: 'selectSingle' | 'selectMultiple';
  multiple?: boolean;
  isMultiple?: boolean;
  element?: unknown;
}

export interface UploadRequestFn {
  (method: string, selector: string, value: string): Promise<string>;
}

export declare class FileChooser {
  constructor(page: Page, request: UploadRequestFn, info: FileChooserEventInfo);
  page(): Page;
  element(): ElementHandle;
  isMultiple(): boolean;
  setFiles(files: InputFiles, options?: SetInputFilesOptions & { release?: boolean }): Promise<void>;
  dispose(): Promise<void>;
}

export interface UploadHooks {
  setInputFiles(selector: string, files: InputFiles, options?: SetInputFilesOptions & {signal?: AbortSignal}): Promise<void>;
  setFileChooserIntercept(enabled: boolean): Promise<void>;
  createFileChooser(info: FileChooserEventInfo): FileChooser;
}

export type UploadPayloadBody =
  | { kind: 'clear'; timeout?: number }
  | { kind: 'paths'; paths: string[]; timeout?: number }
  | {
      kind: 'payloads';
      payloads: Array<{ name: string; mimeType: string; buffer: string; lastModifiedMs?: number }>;
      timeout?: number;
    };

export declare function normalizeUploadPayload(
  files: InputFiles,
  options?: SetInputFilesOptions
): UploadPayloadBody;

export declare function createFileChooser(
  page: Page,
  request: UploadRequestFn,
  info: FileChooserEventInfo
): FileChooser;

export declare function installUploads(page: Page, request: UploadRequestFn): UploadHooks;
