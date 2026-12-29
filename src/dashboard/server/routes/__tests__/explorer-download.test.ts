/** PAN-5188 WI-2: GET /api/explorer/download streams file bytes with single-range support and hardened headers. */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

import { Option } from 'effect';
import { HttpServerResponse } from 'effect/unstable/http';
import { outsideRootId } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { explorerError } from '../../services/explorer/errors.js';
import { DOWNLOAD_CSP } from '../../../../lib/http/download-headers.js';
import type { ExplorerRoot } from '../../services/explorer/roots.js';
import { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } from '../../../../lib/internal-token.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { allowFileOnce, allowFolder, describeOutsideFile } from '../../services/outside-files.js';
import { handleExplorerDownload, parseRange } from '../explorer.js';

const execFileAsync = promisify(execFile);
const TOKEN = 'explorer-download-internal-token';
const BODY = 'hello, explorer';

let dir: string;
let root: ExplorerRoot;

function fakeRequest(query: string, headers: Record<string, string> = {}, credential = true, method = 'GET') {
  return {
    method,
    url: `/api/explorer/download?${query}`,
    headers: credential ? { [INTERNAL_TOKEN_HEADER]: TOKEN, ...headers } : headers,
    remoteAddress: Option.none(),
  } as unknown as Parameters<typeof handleExplorerDownload>[0];
}

const resolveExplorerRoot = vi.fn(async (_rootId: string) => root);

async function download(path: string, extra: { query?: string; headers?: Record<string, string> } = {}) {
  const query = `root=issue:PAN-1&path=${encodeURIComponent(path)}${extra.query ?? ''}`;
  const response = HttpServerResponse.toWeb(
    await handleExplorerDownload(fakeRequest(query, extra.headers), { resolveExplorerRoot }),
  );
  return { response, status: response.status, headers: response.headers, body: await response.text() };
}

beforeEach(async () => {
  process.env.OVERDECK_INTERNAL_TOKEN = TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  dir = await realpath(await mkdtemp(join(tmpdir(), 'pan-5188-download-')));
  root = { kind: 'issue', id: 'issue:PAN-1', absPath: dir, writable: true, projectKey: 'p', defaultBranch: 'main' };
  resolveExplorerRoot.mockClear();
  await writeFile(join(dir, 'note.txt'), BODY);
  await writeFile(join(dir, 'empty.txt'), '');
  await writeFile(join(dir, 'page.html'), '<script>alert(1)</script>');
  await writeFile(join(dir, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await mkdir(join(dir, 'sub'));
});

afterEach(async () => {
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  await rm(dir, { recursive: true, force: true });
});

describe('parseRange', () => {
  it.each([
    [undefined, 10, { kind: 'full' }],
    ['bytes=0-3', 10, { kind: 'partial', start: 0, end: 3 }],
    ['bytes=5-', 10, { kind: 'partial', start: 5, end: 9 }],
    ['bytes=-2', 10, { kind: 'partial', start: 8, end: 9 }],
    ['bytes=-20', 10, { kind: 'partial', start: 0, end: 9 }],
    ['bytes=2-99', 10, { kind: 'partial', start: 2, end: 9 }],
    ['bytes=0-1,4-5', 10, { kind: 'full' }],
    ['bytes=5-2', 10, { kind: 'full' }],
    ['items=0-1', 10, { kind: 'full' }],
    ['bytes=-', 10, { kind: 'full' }],
    ['bytes=10-', 10, { kind: 'unsatisfiable' }],
    ['bytes=0-', 0, { kind: 'unsatisfiable' }],
    ['bytes=-0', 10, { kind: 'unsatisfiable' }],
  ] as const)('%s on %d bytes', (header, size, expected) => {
    expect(parseRange(header, size)).toEqual(expected);
  });
});

describe('handleExplorerDownload', () => {
  it('streams a file with 200, its exact bytes and Content-Length', async () => {
    const result = await download('note.txt');
    expect(result.status).toBe(200);
    expect(result.body).toBe(BODY);
    expect(result.headers.get('content-length')).toBe(String(BODY.length));
    expect(result.headers.get('accept-ranges')).toBe('bytes');
    expect(result.headers.get('cache-control')).toBe('no-store');
  });

  it('answers Range: bytes=0-3 with 206 and four bytes', async () => {
    const result = await download('note.txt', { headers: { range: 'bytes=0-3' } });
    expect(result.status).toBe(206);
    expect(result.headers.get('content-range')).toBe(`bytes 0-3/${BODY.length}`);
    expect(result.headers.get('content-length')).toBe('4');
    expect(result.body).toBe('hell');
  });

  it('serves open-ended and suffix ranges, and ignores a multi-range header', async () => {
    expect((await download('note.txt', { headers: { range: 'bytes=5-' } })).body).toBe(BODY.slice(5));
    expect((await download('note.txt', { headers: { range: 'bytes=-2' } })).body).toBe(BODY.slice(-2));
    const multi = await download('note.txt', { headers: { range: 'bytes=0-1,4-5' } });
    expect(multi.status).toBe(200);
    expect(multi.body).toBe(BODY);
  });

  it('answers 416 with bytes */<size> when the range is unsatisfiable', async () => {
    const past = await download('note.txt', { headers: { range: `bytes=${BODY.length}-` } });
    expect(past.status).toBe(416);
    expect(past.headers.get('content-range')).toBe(`bytes */${BODY.length}`);
    expect(past.body).toBe('');
    expect(past.headers.get('content-security-policy')).toBe(DOWNLOAD_CSP);

    const empty = await download('empty.txt', { headers: { range: 'bytes=0-' } });
    expect(empty.status).toBe(416);
    expect(empty.headers.get('content-range')).toBe('bytes */0');
  });

  it('streams an empty file with 200 and no range', async () => {
    const result = await download('empty.txt');
    expect(result.status).toBe(200);
    expect(result.body).toBe('');
    expect(result.headers.get('content-length')).toBe('0');
  });

  it('serves .html with inline=1 as text/plain with nosniff and the sandbox CSP', async () => {
    const result = await download('page.html', { query: '&inline=1' });
    expect(result.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(result.headers.get('x-content-type-options')).toBe('nosniff');
    expect(result.headers.get('content-security-policy')).toBe(DOWNLOAD_CSP);
  });

  it('serves .png with inline=1 as inline and ignores extra query parameters', async () => {
    const result = await download('pic.png', { query: '&inline=1&rev=abc' });
    expect(result.headers.get('content-type')).toBe('image/png');
    expect(result.headers.get('content-disposition')).toMatch(/^inline/u);
  });

  it('refuses a request without a credential with 401 before resolving the root', async () => {
    const response = await handleExplorerDownload(fakeRequest('root=issue:PAN-1&path=note.txt', {}, false), {
      resolveExplorerRoot,
    });
    expect(response.status).toBe(401);
    expect(resolveExplorerRoot).not.toHaveBeenCalled();
  });

  it('answers 400 without a root', async () => {
    const response = await handleExplorerDownload(fakeRequest('path=note.txt'), { resolveExplorerRoot });
    expect(response.status).toBe(400);
  });

  it('maps resolver errors to HTTP status with their code', async () => {
    const outside = await handleExplorerDownload(fakeRequest('root=issue:PAN-1&path=x'), {
      resolveExplorerRoot,
      resolveInsideRoot: async () => {
        throw explorerError('PATH_OUTSIDE_ROOT', 'outside');
      },
    });
    expect(outside.status).toBe(400);
    expect(JSON.parse(await HttpServerResponse.toWeb(outside).text())).toMatchObject({ code: 'PATH_OUTSIDE_ROOT' });

    const missingRoot = await handleExplorerDownload(fakeRequest('root=issue:PAN-404&path=x'), {
      resolveExplorerRoot: async () => {
        throw explorerError('ROOT_NOT_FOUND', 'no root');
      },
    });
    expect(missingRoot.status).toBe(404);
    expect(JSON.parse(await HttpServerResponse.toWeb(missingRoot).text())).toMatchObject({ code: 'ROOT_NOT_FOUND' });
  });

  it('answers 404 for a missing file', async () => {
    expect((await download('nope.txt')).status).toBe(404);
  });

  it('streams a directory as an attachment named <name>.tar.gz', async () => {
    await writeFile(join(dir, 'sub', 'inner.txt'), 'inner');
    const folder = await download('sub');
    expect(folder.status).toBe(200);
    expect(folder.headers.get('content-type')).toBe('application/gzip');
    expect(folder.headers.get('content-disposition')).toMatch(/^attachment; filename="sub\.tar\.gz"/u);
    expect(folder.headers.get('x-content-type-options')).toBe('nosniff');
    expect(folder.headers.get('content-security-policy')).toBe(DOWNLOAD_CSP);
    expect(folder.headers.get('content-length')).toBeNull();

    const whole = await download('');
    expect(whole.headers.get('content-disposition')).toContain(`filename="${basename(dir)}.tar.gz"`);
  });

  it('closes the file handle when the client cancels the body mid-stream', async () => {
    if (process.platform !== 'linux') return;
    const big = join(dir, 'big.bin');
    await writeFile(big, Buffer.alloc(1024 * 1024, 7));
    const openOn = async (path: string) => {
      const fds = await readdir('/proc/self/fd');
      const links = await Promise.all(fds.map((fd) => readlink(`/proc/self/fd/${fd}`).catch(() => '')));
      return links.filter((link) => link === path).length;
    };
    const response = HttpServerResponse.toWeb(
      await handleExplorerDownload(fakeRequest('root=issue:PAN-1&path=big.bin'), { resolveExplorerRoot }),
    );
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    expect(await openOn(big)).toBe(1);
    await reader.cancel();
    await vi.waitFor(async () => expect(await openOn(big)).toBe(0));
  });

  it('answers HEAD with headers only, without opening the file or spawning tar', async () => {
    const spawn = vi.fn();
    const file = await handleExplorerDownload(fakeRequest('root=issue:PAN-1&path=note.txt', { range: 'bytes=0-1' }, true, 'HEAD'), {
      resolveExplorerRoot,
      spawn: spawn as never,
    });
    expect(file.status).toBe(200);
    expect(file.headers['content-length']).toBe(String(BODY.length));
    expect(file.headers['content-security-policy']).toBe(DOWNLOAD_CSP);
    expect(file.body._tag).toBe('Empty');

    const folder = await handleExplorerDownload(fakeRequest('root=issue:PAN-1&path=sub', {}, true, 'HEAD'), {
      resolveExplorerRoot,
      spawn: spawn as never,
    });
    expect(folder.status).toBe(200);
    expect(folder.headers['content-type']).toBe('application/gzip');
    expect(folder.body._tag).toBe('Empty');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('answers 404 for a FIFO without hanging', async () => {
    if (process.platform === 'win32') return;
    await execFileAsync('mkfifo', [join(dir, 'pipe')]);
    const result = await download('pipe');
    expect(result.status).toBe(404);
  });
});

describe('handleExplorerDownload on an outside: root (PAN-7858)', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'pan-7858-home-'));
    vi.stubEnv('OVERDECK_HOME', home);
    closeOverdeckDatabase();
  });

  afterEach(async () => {
    closeOverdeckDatabase();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  async function outside(name: string, headers: Record<string, string> = {}, method = 'GET') {
    const query = `root=${encodeURIComponent(outsideRootId(dir))}&path=${encodeURIComponent(name)}&inline=1`;
    const response = await handleExplorerDownload(fakeRequest(query, headers, true, method));
    return { empty: response.body._tag === 'Empty', web: HttpServerResponse.toWeb(response) };
  }

  it('answers 403 OUTSIDE_NOT_ALLOWED without a permission', async () => {
    const { web } = await outside('note.txt');
    expect(web.status).toBe(403);
    expect(await web.json()).toMatchObject({ code: 'OUTSIDE_NOT_ALLOWED' });
  });

  it('serves an allowed picture whole, by range and as headers only', async () => {
    const shown = await describeOutsideFile(join(dir, 'pic.png'));
    expect(await allowFileOnce(shown.path, shown.identity ?? '')).toMatchObject({ ok: true });

    const { web } = await outside('pic.png');
    expect(web.status).toBe(200);
    expect(web.headers.get('content-type')).toBe('image/png');
    expect([...new Uint8Array(await web.arrayBuffer())]).toEqual([0x89, 0x50, 0x4e, 0x47]);

    const range = (await outside('pic.png', { range: 'bytes=1-2' })).web;
    expect(range.status).toBe(206);
    expect(range.headers.get('content-range')).toBe('bytes 1-2/4');
    expect([...new Uint8Array(await range.arrayBuffer())]).toEqual([0x50, 0x4e]);

    const head = await outside('pic.png', {}, 'HEAD');
    expect(head.empty).toBe(true);
    expect(head.web.status).toBe(200);
    expect(head.web.headers.get('content-length')).toBe('4');
  });

  it('refuses a folder and a path that is not one file name, also in an allowed folder', async () => {
    const shown = await describeOutsideFile(join(dir, 'note.txt'));
    await writeFile(join(dir, 'sub', 'inner.txt'), 'inner');
    expect(await allowFolder(shown.path, dir)).toMatchObject({ ok: true });
    expect((await outside('note.txt')).web.status).toBe(200);
    expect((await outside('sub')).web.status).toBe(404);
    for (const name of ['', '..', '../x', 'sub/inner.txt', 'sub\\inner.txt']) expect((await outside(name)).web.status, name).toBe(400);
  });
});
