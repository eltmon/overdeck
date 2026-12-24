/**
 * How the dashboard's own files are sent (PAN-7177).
 *
 * The name of a file under `/assets/` changes with its content (a hash, or the
 * library's version in its folder), so a browser keeps it for good. A script or
 * stylesheet goes out as the gzip copy that the build wrote beside it
 * (`frontend/compressAssets.ts`); nothing is compressed per request, and API
 * answers are never compressed. `index.html` names the current files, so it is
 * never cached: an old one would load an old build.
 */
import { Effect, FileSystem } from 'effect';
import { HttpServerResponse } from 'effect/unstable/http';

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

/** The answer for one file; `relativePath` is its path below the static root. */
export const staticFileResponse = Effect.fn(function* (filePath: string, relativePath: string, acceptEncoding: string | undefined) {
  if (filePath.endsWith('index.html')) {
    return HttpServerResponse.setHeader(yield* HttpServerResponse.file(filePath), 'Cache-Control', NEVER_CACHED);
  }
  if (!relativePath.split('\\').join('/').startsWith('assets/')) return yield* HttpServerResponse.file(filePath);

  const contentType = CONTENT_TYPES[filePath.slice(filePath.lastIndexOf('.') + 1)];
  if (!contentType) return HttpServerResponse.setHeader(yield* HttpServerResponse.file(filePath), 'Cache-Control', IMMUTABLE);

  const headers = { 'Cache-Control': IMMUTABLE, Vary: 'Accept-Encoding' };
  const compressed = `${filePath}.gz`;
  const fileSystem = yield* FileSystem.FileSystem;
  if (acceptsGzip(acceptEncoding) && (yield* fileSystem.exists(compressed).pipe(Effect.orElseSucceed(() => false)))) {
    return HttpServerResponse.setHeaders(yield* HttpServerResponse.file(compressed), { ...headers, 'Content-Encoding': 'gzip', 'Content-Type': contentType });
  }
  return HttpServerResponse.setHeaders(yield* HttpServerResponse.file(filePath), headers);
});
