import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { scanWiki } from '../../scan.js';
import { DEFAULT_VIEWER_PORT, VIEWER_PAGE_CSP, startWikiViewer, viewerPageUrl, type WikiViewer } from '../server.js';

let dir: string;
let root: string;
let webDir: string;
let viewer: WikiViewer | undefined;
let blocker: Server | undefined;
let fixtureBefore: Map<string, string>;

interface Response {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function fetchRaw(path: string, opts: { method?: string; host?: string } = {}): Promise<Response> {
  const port = viewer!.port;
  return new Promise((resolveResponse, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: { host: opts.host ?? `127.0.0.1:${port}` } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolveResponse({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function fetchJson(path: string): Promise<{ status: number; json: unknown }> {
  const res = await fetchRaw(path);
  return { status: res.status, json: JSON.parse(res.body.toString('utf8')) };
}

async function snapshot(base: string): Promise<Map<string, string>> {
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  const result = new Map<string, string>();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const abs = join(entry.parentPath, entry.name);
    result.set(abs, (await readFile(abs)).toString('base64'));
  }
  return result;
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'viewer-server-')));
  root = join(dir, 'my-wiki');
  webDir = join(dir, 'web');
  await mkdir(join(root, 'wiki'), { recursive: true });
  await mkdir(join(root, 'raw'));
  await mkdir(join(root, 'assets'));
  await mkdir(join(root, '.git'));
  await writeFile(join(root, 'index.md'), '# Home\n\n- [A](wiki/a.md)\n- [B](wiki/b.md)\n');
  await writeFile(join(root, 'log.md'), '# Log\n');
  await writeFile(join(root, 'wiki', 'a.md'), '# Alpha\n\nThe gateway page.\n');
  await writeFile(join(root, 'wiki', 'b.md'), '# Beta\n\nSee [A](a.md).\n');
  await writeFile(join(root, 'raw', 'notes.md'), '# Notes\n');
  await writeFile(join(root, 'raw', 'blob.dat'), Buffer.from([0x41, 0x00, 0x42]));
  await writeFile(join(root, 'assets', 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await writeFile(join(root, '.git', 'config'), '[core]\n');
  await writeFile(join(dir, 'secret.txt'), 'secret\n');
  await symlink(join(dir, 'secret.txt'), join(root, 'wiki', 'out.md'));
  await mkdir(join(webDir, 'assets'), { recursive: true });
  await writeFile(join(webDir, 'index.html'), '<!doctype html><div id="root"></div>');
  await writeFile(join(webDir, 'assets', 'app-abc.js'), 'console.log(1);');
  await writeFile(join(webDir, '.hidden'), 'hidden');
  fixtureBefore = await snapshot(root);
});

afterEach(async () => {
  await viewer?.close();
  viewer = undefined;
  if (blocker) {
    await new Promise<void>((resolveClose) => blocker!.close(() => resolveClose()));
    blocker = undefined;
  }
  // NFR-2: whatever a test asked of the server, the wiki is unchanged.
  expect(await snapshot(root)).toEqual(fixtureBefore);
  await rm(dir, { recursive: true, force: true });
});

describe('startWikiViewer', () => {
  beforeEach(async () => {
    viewer = await startWikiViewer({ rootDir: root, webDir, port: 0 });
  });

  it('info returns the folder name and the kind', async () => {
    await expect(fetchJson('/api/info')).resolves.toEqual({ status: 200, json: { label: 'my-wiki', kind: 'karpathy' } });
  });

  it('index returns the scan', async () => {
    const { status, json } = await fetchJson('/api/index');
    expect(status).toBe(200);
    expect(json).toEqual(JSON.parse(JSON.stringify(await scanWiki(root))));
  });

  it('index omits a dot-file page and a reading path whose real path is outside the root', async () => {
    await writeFile(join(root, 'wiki', '.private.md'), '---\ntitle: Private\n---\n# Private\n');
    await writeFile(join(dir, 'outside-toc.md'), '# Reading path\n\n## Private\n\nConfidential intro.\n\n1. [Alpha](wiki/a.md)\n');
    await symlink(join(dir, 'outside-toc.md'), join(root, 'wiki', 'toc.md'));
    fixtureBefore = await snapshot(root);

    const { status, json } = await fetchJson('/api/index');
    expect(status).toBe(200);
    const index = json as { pages: { path: string }[]; toc: unknown };
    expect(index.pages.map((page) => page.path)).toEqual(['wiki/a.md', 'wiki/b.md']);
    expect(index.toc).toBeNull();
    expect(JSON.stringify(json)).not.toContain('Confidential');
  });

  it("page returns a file's text", async () => {
    const res = await fetchRaw('/api/page?path=wiki/a.md');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.toString('utf8')).toBe('# Alpha\n\nThe gateway page.\n');
  });

  it('page answers 404 for a path that leaves the root and for .git/config', async () => {
    expect((await fetchRaw('/api/page?path=../secret.txt')).status).toBe(404);
    expect((await fetchRaw(`/api/page?path=${encodeURIComponent('../../package.json')}`)).status).toBe(404);
    expect((await fetchRaw('/api/page?path=.git/config')).status).toBe(404);
    expect((await fetchRaw('/api/page?path=wiki')).status).toBe(404);
    expect((await fetchRaw('/api/page')).status).toBe(400);
  });

  it('page answers 404 for the symlink that leaves the root', async () => {
    expect((await fetchRaw('/api/page?path=wiki/out.md')).status).toBe(404);
  });

  it('page answers 415 for a binary file', async () => {
    const { status, json } = await fetchJson('/api/page?path=raw/blob.dat');
    expect(status).toBe(415);
    expect(json).toEqual({ error: 'This file cannot be shown as a page.' });
  });

  it('stat reports file, dir and missing', async () => {
    await expect(fetchJson('/api/stat?path=wiki/a.md')).resolves.toEqual({ status: 200, json: { kind: 'file' } });
    await expect(fetchJson('/api/stat?path=wiki')).resolves.toEqual({ status: 200, json: { kind: 'dir' } });
    await expect(fetchJson('/api/stat?path=wiki/none.md')).resolves.toEqual({ status: 200, json: { kind: 'missing' } });
    await expect(fetchJson('/api/stat?path=.git/config')).resolves.toEqual({ status: 200, json: { kind: 'missing' } });
  });

  it('asset serves an svg with nosniff and the sandbox CSP', async () => {
    const res = await fetchRaw('/api/asset?path=assets/pic.svg');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/svg+xml');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain('sandbox');
    expect(res.headers['accept-ranges']).toBeUndefined();
    expect(res.body.toString('utf8')).toContain('<svg');
    expect((await fetchRaw('/api/asset?path=wiki/out.md')).status).toBe(404);
  });

  it('search returns hits', async () => {
    await expect(fetchJson('/api/search?q=GATEWAY')).resolves.toEqual({
      status: 200,
      json: { hits: [{ path: 'wiki/a.md', line: 3, preview: 'The gateway page.' }] },
    });
    expect((await fetchRaw('/api/search')).status).toBe(400);
  });

  it('the home page and /p/wiki/a.md both return index.html with the page CSP', async () => {
    for (const path of ['/', '/p/wiki/a.md', '/?c=wiki/a']) {
      const res = await fetchRaw(path);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(res.headers['cache-control']).toBe('no-cache');
      expect(res.headers['content-security-policy']).toBe(VIEWER_PAGE_CSP);
      expect(res.body.toString('utf8')).toContain('<div id="root">');
    }
  });

  it('a static asset has a long cache lifetime', async () => {
    const res = await fetchRaw('/assets/app-abc.js');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect((await fetchRaw('/assets/missing.js')).status).toBe(404);
    // %2f survives URL parsing, so the decoded path is ../secret.txt, which exists beside webDir.
    expect((await fetchRaw('/%2e%2e%2fsecret.txt')).status).toBe(404);
    expect((await fetchRaw('/.hidden')).status).toBe(404);
  });

  it('HEAD sends headers and no body', async () => {
    const res = await fetchRaw('/api/page?path=wiki/a.md', { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.body.length).toBe(0);
  });

  it('POST answers 405', async () => {
    const res = await fetchRaw('/api/info', { method: 'POST' });
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('GET, HEAD');
  });

  it('a foreign Host answers 403', async () => {
    expect((await fetchRaw('/api/info', { host: 'evil.example' })).status).toBe(403);
    expect((await fetchRaw('/api/info', { host: `localhost:${viewer!.port}` })).status).toBe(200);
  });

  it('every response has Cross-Origin-Resource-Policy: same-origin', async () => {
    const paths = ['/api/info', '/api/page?path=../secret.txt', '/', '/assets/app-abc.js', '/nope'];
    for (const path of paths) {
      const res = await fetchRaw(path);
      expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
    }
    const post = await fetchRaw('/api/info', { method: 'POST' });
    expect(post.headers['cross-origin-resource-policy']).toBe('same-origin');
  });
});

describe('startWikiViewer refusals and ports', () => {
  it('a missing viewer page rejects with the build hint', async () => {
    await expect(startWikiViewer({ rootDir: root, webDir: join(dir, 'nope'), port: 0 })).rejects.toThrow(
      `The viewer page is missing: ${join(dir, 'nope', 'index.html')}. Run \`npm run build\`.`,
    );
  });

  it('a non-wiki folder rejects', async () => {
    await expect(startWikiViewer({ rootDir: webDir, webDir, port: 0 })).rejects.toThrow('Not a wiki root');
  });

  it('with the default port taken, the server takes another port', async () => {
    const server = createServer();
    await new Promise<void>((resolveListen) => {
      server.once('error', () => resolveListen());
      server.listen(DEFAULT_VIEWER_PORT, '127.0.0.1', () => {
        blocker = server;
        resolveListen();
      });
    });
    viewer = await startWikiViewer({ rootDir: root, webDir });
    expect(viewer.port).not.toBe(DEFAULT_VIEWER_PORT);
    expect(viewer.url).toBe(`http://127.0.0.1:${viewer.port}`);
  });

  it('viewerPageUrl encodes each segment', () => {
    const base = { url: 'http://127.0.0.1:4650' };
    expect(viewerPageUrl(base)).toBe('http://127.0.0.1:4650/');
    expect(viewerPageUrl(base, 'wiki/a b#c.md')).toBe('http://127.0.0.1:4650/p/wiki/a%20b%23c.md');
  });
});
