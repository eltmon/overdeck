/** PAN-7177: the page's files are kept by the browser and sent compressed. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { layer as httpPlatformLayer } from '@effect/platform-node/NodeHttpPlatform';
import { layer as nodeServicesLayer } from '@effect/platform-node/NodeServices';
import { Effect, Layer } from 'effect';
import { HttpServerResponse } from 'effect/unstable/http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeGzipCopies } from '../../frontend/compressAssets.js';
import { acceptsGzip, staticFileResponse } from '../static-file.js';

const SCRIPT = 'export const value = 1;\n'.repeat(200);
let root = '';

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'overdeck-static-'));
  mkdirSync(join(root, 'assets', 'pdfjs-5'), { recursive: true });
  writeFileSync(join(root, 'index.html'), '<html></html>');
  writeFileSync(join(root, 'sw.js'), SCRIPT);
  writeFileSync(join(root, 'assets', 'index-abc123.js'), SCRIPT);
  writeFileSync(join(root, 'assets', 'tiny-abc123.js'), 'x');
  writeFileSync(join(root, 'assets', 'index-abc123.js.map'), SCRIPT);
  writeFileSync(join(root, 'assets', 'pdfjs-5', 'style.css'), SCRIPT);
  writeFileSync(join(root, 'assets', 'font-abc123.woff2'), 'font');
  expect(await writeGzipCopies(join(root, 'assets'))).toBe(2);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function get(path: string, acceptEncoding?: string) {
  const response = await Effect.runPromise(
    staticFileResponse(join(root, path), path, acceptEncoding).pipe(Effect.provide(Layer.mergeAll(httpPlatformLayer, nodeServicesLayer))),
  );
  return HttpServerResponse.toWeb(response);
}

describe('staticFileResponse', () => {
  it('sends the gzip copy of a script, typed as a script and kept for good', async () => {
    const res = await get('assets/index-abc123.js', 'gzip, deflate, br');
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('content-type')).toBe('text/javascript');
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(res.headers.get('vary')).toBe('Accept-Encoding');
    const body = Buffer.from(await res.arrayBuffer());
    expect(Number(res.headers.get('content-length'))).toBe(body.length);
    expect(gunzipSync(body).toString()).toBe(SCRIPT);
  });

  it('sends the plain file to a client that does not take gzip, and when there is no copy', async () => {
    for (const res of [await get('assets/index-abc123.js'), await get('assets/tiny-abc123.js', 'gzip')]) {
      expect(res.headers.get('content-encoding')).toBeNull();
      expect(res.headers.get('cache-control')).toContain('immutable');
      expect(res.headers.get('vary')).toBe('Accept-Encoding');
    }
  });

  it('compresses a stylesheet in a folder, and keeps a font as it is', async () => {
    expect((await get('assets/pdfjs-5/style.css', 'gzip')).headers.get('content-type')).toBe('text/css; charset=utf-8');
    const font = await get('assets/font-abc123.woff2', 'gzip');
    expect(font.headers.get('content-encoding')).toBeNull();
    expect(font.headers.get('cache-control')).toContain('immutable');
  });

  it('never lets a browser keep index.html, and sets nothing on files with a fixed name', async () => {
    expect((await get('index.html', 'gzip')).headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate');
    expect((await get('sw.js', 'gzip')).headers.get('cache-control')).toBeNull();
  });
});

describe('acceptsGzip', () => {
  it.each([['gzip, br', true], ['br;q=1.0, GZIP;q=0.5', true], ['gzip;q=0', false], ['gzip; q=0.0', false], ['br', false], [undefined, false]])('%s → %s', (header, accepted) => {
    expect(acceptsGzip(header)).toBe(accepted);
  });
});
