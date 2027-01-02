/**
 * How the dashboard's own files are sent (PAN-7177).
 *
 * The name of a file under `/assets/` changes with its content (a hash, or the
 * library's version in its folder), so a browser keeps it for good. A script or
 * stylesheet goes out as the gzip copy that the build wrote beside it
 * (`frontend/compressAssets.ts`); no file is compressed per request. API
 * answers are compressed only inside a secure channel
 * (`channel-compression-layer.ts`, PAN-7186). `index.html` names the current files, so it is
 * never cached: an old one would load an old build.
 *
 * After a start the main thread is busy, and every step of an answer waits for
 * its turn. So the files that `index.html` names are kept in memory and answered
 * in one step (PAN-7369).
 *
 * While Home is simple, `index.html` says so in `<html data-home-view="simple">`, so
 * the first paint of a fresh Overdeck is right (PAN-8315). `data-trial` says that a trial of the first day has
 * something to show (PAN-8467). Otherwise its bytes stay as they are.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { Effect, FileSystem } from 'effect';
import { HttpServerResponse } from 'effect/http';

import { readHomeViewState } from '../../lib/overdeck/home-view.js';
import { trialFirstPaint } from './services/trial-service.js';

const IMMUTABLE = 'public, max-age=31536000, immutable';
const NEVER_CACHED = 'no-cache, no-store, must-revalidate';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  js: 'text/javascript',
  mjs: 'text/javascript',
  css: 'text/css; charset=utf-8',
};

/** True when an Accept-Encoding header allows gzip (`gzip;q=0` refuses it). */
export function acceptsGzip(header: string | undefined): boolean {
  return (header ?? '').split(',').some((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    return name?.trim() === 'gzip' && !params.some((param) => /^\s*q=0(\.0*)?\s*$/.test(param));
  });
}

interface KeptFile { readonly body: Uint8Array; readonly contentType: string; readonly gzip: boolean }

/** By path below the static root (`assets/index-abc.js`). */
let keptFiles: ReadonlyMap<string, KeptFile> = new Map();

function assetResponse({ body, contentType, gzip }: KeptFile) {
  return HttpServerResponse.uint8Array(body, {
    contentType,
    headers: { 'Cache-Control': IMMUTABLE, Vary: 'Accept-Encoding', ...(gzip ? { 'Content-Encoding': 'gzip' } : {}) },
  });
}

function contentTypeOf(path: string): string | undefined {
  return CONTENT_TYPES[path.slice(path.lastIndexOf('.') + 1)];
}

/**
 * Keep the scripts and stylesheets that `index.html` names: the gzip copy, or
 * the file itself when it has none. `index.html` is not kept, because a
 * workspace dashboard rebuilds it under a running server. Never throws: without
 * a built frontend nothing is kept.
 */
export async function keepFirstPageFiles(staticRoot: string): Promise<void> {
  const html = await readFile(join(staticRoot, 'index.html'), 'utf8').catch(() => '');
  const names = new Set(Array.from(html.matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g), (match) => match[1]!));
  const kept = new Map<string, KeptFile>();
  await Promise.all([...names].map(async (name) => {
    const contentType = contentTypeOf(name);
    if (!contentType) return;
    const compressed = await readFile(join(staticRoot, `${name}.gz`)).catch(() => null);
    const body = compressed ?? await readFile(join(staticRoot, name)).catch(() => null);
    if (body) kept.set(name, { body, contentType, gzip: compressed !== null });
  }));
  keptFiles = kept;
}

/** The answer from memory, or null when the file is not kept or the client refuses the kept gzip copy. */
export function keptFileResponse(relativePath: string, acceptEncoding: string | undefined): HttpServerResponse.HttpServerResponse | null {
  const file = keptFiles.get(relativePath.split('\\').join('/'));
  if (!file || (file.gzip && !acceptsGzip(acceptEncoding))) return null;
  return assetResponse(file);
}

/** The answer for one file; `relativePath` is its path below the static root. */
export const staticFileResponse = Effect.fn(function* (filePath: string, relativePath: string, acceptEncoding: string | undefined) {
  if (relativePath === 'index.html') {
    const [{ view }, trial] = yield* Effect.promise(() => Promise.all([readHomeViewState(), trialFirstPaint()]));
    const attributes = `${view === 'simple' ? ' data-home-view="simple"' : ''}${trial ? ` data-trial="${trial}"` : ''}`;
    if (attributes !== '') {
      const html = yield* (yield* FileSystem.FileSystem).readFileString(filePath);
      return HttpServerResponse.text(html.replace(/<html(?=[\s>])/, `<html${attributes}`), { contentType: 'text/html', headers: { 'Cache-Control': NEVER_CACHED } });
    }
  }
  if (filePath.endsWith('index.html')) {
    return HttpServerResponse.setHeader(yield* HttpServerResponse.file(filePath), 'Cache-Control', NEVER_CACHED);
  }
  if (!relativePath.split('\\').join('/').startsWith('assets/')) return yield* HttpServerResponse.file(filePath);

  const contentType = contentTypeOf(filePath);
  if (!contentType) return HttpServerResponse.setHeader(yield* HttpServerResponse.file(filePath), 'Cache-Control', IMMUTABLE);

  if (acceptsGzip(acceptEncoding)) {
    // Read whole: a stream needs a turn of the main thread for every 64 KB.
    const fileSystem = yield* FileSystem.FileSystem;
    const body = yield* fileSystem.readFile(`${filePath}.gz`).pipe(Effect.orElseSucceed(() => null));
    if (body) return assetResponse({ body, contentType, gzip: true });
  }
  return HttpServerResponse.setHeaders(yield* HttpServerResponse.file(filePath), { 'Cache-Control': IMMUTABLE, Vary: 'Accept-Encoding' });
});
