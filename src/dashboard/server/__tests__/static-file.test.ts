/** PAN-7177: the page's files are kept by the browser and sent compressed. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { layer as httpPlatformLayer } from '@effect/platform-node/NodeHttpPlatform';
import { layer as nodeServicesLayer } from '@effect/platform-node/NodeServices';
import { Effect, FileSystem, Layer } from 'effect';
import { HttpServerResponse } from 'effect/http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeGzipCopies } from '../../frontend/compressAssets.js';
import { acceptsGzip, keepFirstPageFiles, keptFileResponse, staticFileResponse } from '../static-file.js';

const home = vi.hoisted(() => ({ view: 'everything' }));
vi.mock('../../../lib/overdeck/home-view.js', () => ({ readHomeViewState: async () => ({ view: home.view, choice: null, answered: false, offerSimple: false }) }));

const trial = vi.hoisted(() => ({ says: null as string | null }));
vi.mock('../services/trial-service.js', () => ({ trialFirstPaint: async () => trial.says }));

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

describe('index.html and the view of Home (PAN-8315)', () => {
  const PAGE = '<!DOCTYPE html>\n<html lang="en">\n  <head></head><body>&lt;html <html ></body>\n</html>\n';
  let site = '';
  const page = async () => HttpServerResponse.toWeb(await Effect.runPromise(
    staticFileResponse(join(site, 'index.html'), 'index.html', 'gzip').pipe(Effect.provide(Layer.mergeAll(httpPlatformLayer, nodeServicesLayer))),
  ));
  beforeEach(() => {
    site = mkdtempSync(join(tmpdir(), 'overdeck-home-view-'));
    writeFileSync(join(site, 'index.html'), PAGE);
  });
  afterEach(() => {
    home.view = 'everything';
    rmSync(site, { recursive: true, force: true });
  });

  it('is sent as it is while Home shows everything', async () => {
    expect(await (await page()).text()).toBe(PAGE);
  });

  it('says on its first html tag that Home is simple, with the same headers', async () => {
    const full = await page();
    home.view = 'simple';
    const simple = await page();
    expect(await simple.text()).toBe(PAGE.replace('<html lang="en">', '<html data-home-view="simple" lang="en">'));
    for (const name of ['content-type', 'cache-control']) expect(simple.headers.get(name), name).toBe(full.headers.get(name));
  });

  it('says that there is a trial of the first day, also beside the view (PAN-8467)', async () => {
    trial.says = 'inside';
    try {
      home.view = 'simple';
      expect(await (await page()).text()).toBe(PAGE.replace('<html lang="en">', '<html data-home-view="simple" data-trial="inside" lang="en">'));
      home.view = 'everything';
      expect(await (await page()).text()).toBe(PAGE.replace('<html lang="en">', '<html data-trial="inside" lang="en">'));
    } finally {
      trial.says = null;
    }
  });
});

describe('a compressed file that is not kept', () => {
  it('is one read of its gzip copy', async () => {
    const calls: string[] = [];
    const counting = Layer.effect(FileSystem.FileSystem)(Effect.map(FileSystem.FileSystem, (fileSystem) => new Proxy(fileSystem, {
      get: (target, key) => {
        const member = Reflect.get(target, key) as unknown;
        return typeof member !== 'function' ? member : (path: string, ...rest: unknown[]) => {
          calls.push(`${String(key)} ${path.slice(root.length + 1)}`);
          return (member as (...args: unknown[]) => unknown)(path, ...rest);
        };
      },
    }))).pipe(Layer.provide(nodeServicesLayer));
    const response = await Effect.runPromise(
      staticFileResponse(join(root, 'assets/index-abc123.js'), 'assets/index-abc123.js', 'gzip')
        .pipe(Effect.provide(Layer.mergeAll(httpPlatformLayer, nodeServicesLayer, counting))),
    );
    expect(calls).toEqual(['readFile assets/index-abc123.js.gz']);
    expect(gunzipSync(Buffer.from(await HttpServerResponse.toWeb(response).arrayBuffer())).toString()).toBe(SCRIPT);
  });
});

describe('the files of the first page (PAN-7369)', () => {
  let site = '';
  const kept = (path: string, acceptEncoding?: string) => {
    const response = keptFileResponse(path, acceptEncoding);
    return response && HttpServerResponse.toWeb(response);
  };

  beforeEach(async () => {
    site = mkdtempSync(join(tmpdir(), 'overdeck-first-page-'));
    mkdirSync(join(site, 'assets'));
    writeFileSync(join(site, 'index.html'), `<script type="module" crossorigin src="/assets/index-a1.js"></script>
      <link rel="modulepreload" crossorigin href="/assets/tiny-a1.js"><link rel="stylesheet" crossorigin href="/assets/index-a1.css">
      <link rel="icon" href="/favicon.svg"><link rel="modulepreload" href="/assets/gone-a1.js">`);
    for (const name of ['index-a1.js', 'index-a1.css', 'lazy-a1.js']) writeFileSync(join(site, 'assets', name), SCRIPT);
    writeFileSync(join(site, 'assets', 'tiny-a1.js'), 'x');
    await writeGzipCopies(join(site, 'assets'));
    await keepFirstPageFiles(site);
  });
  afterEach(async () => {
    rmSync(site, { recursive: true, force: true });
    await keepFirstPageFiles(site); // the folder is gone, so this forgets the files
  });

  it('are answered from memory with the headers of a file from the disk', async () => {
    const fromDisk = await get('assets/index-abc123.js', 'gzip');
    rmSync(join(site, 'assets'), { recursive: true });
    const res = kept('assets/index-a1.js', 'gzip, br')!;
    for (const name of ['cache-control', 'vary', 'content-type', 'content-length', 'content-encoding']) {
      expect(res.headers.get(name), name).toBe(fromDisk.headers.get(name));
      expect(res.headers.get(name), name).not.toBeNull();
    }
    expect(gunzipSync(Buffer.from(await res.arrayBuffer())).toString()).toBe(SCRIPT);
    expect(kept('assets/index-a1.css', 'gzip')!.headers.get('content-type')).toBe('text/css; charset=utf-8');
  });

  it('keep a small file without a gzip copy as it is', async () => {
    for (const encoding of ['gzip', undefined]) {
      const res = kept('assets/tiny-a1.js', encoding)!;
      expect(res.headers.get('content-encoding')).toBeNull();
      expect(res.headers.get('content-length')).toBe('1');
      expect(await res.text()).toBe('x');
    }
  });

  it('leave a client that refuses gzip, a file index.html does not name and index.html itself to the disk', () => {
    expect(kept('assets/index-a1.js')).toBeNull();
    expect(kept('assets/index-a1.js', 'gzip;q=0')).toBeNull();
    for (const path of ['assets/lazy-a1.js', 'assets/gone-a1.js', 'index.html', 'favicon.svg']) expect(kept(path, 'gzip'), path).toBeNull();
  });

  it('keep nothing and report nothing without a built frontend', async () => {
    const logs = [vi.spyOn(console, 'error').mockImplementation(() => {}), vi.spyOn(console, 'warn').mockImplementation(() => {})];
    await expect(keepFirstPageFiles(join(site, 'no-such-folder'))).resolves.toBeUndefined();
    expect(kept('assets/index-a1.js', 'gzip')).toBeNull();
    for (const log of logs) {
      expect(log).not.toHaveBeenCalled();
      log.mockRestore();
    }
  });
});

describe('acceptsGzip', () => {
  it.each([['gzip, br', true], ['br;q=1.0, GZIP;q=0.5', true], ['gzip;q=0', false], ['gzip; q=0.0', false], ['br', false], [undefined, false]])('%s → %s', (header, accepted) => {
    expect(acceptsGzip(header)).toBe(accepted);
  });
});
