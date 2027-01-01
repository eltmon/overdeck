/** PAN-8329 WI-1: a file behind a link, from its object to the two public routes. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INTEGRATION_CHAT_LIMITS } from '../../../../packages/contracts/src/connect.ts';
import { base64UrlBytes } from '../../../../services/connect/src/push/jwt.ts';
import { callSharedFile, SHARED_FILE_KEPT_MS, sharedFileUrl, sizeText } from '../../../../services/connect/src/integrations/google-chat-shared-file.ts';
import { handle } from '../../../../services/connect/src/routes.ts';
import { ADA, googleChatWorld, NOW } from './google-chat-harness.ts';

const FILES = 'https://files.test';
const PIECE = INTEGRATION_CHAT_LIMITS.uploadPieceBytes;
const NAME = 'Entwurf "Größe" 100%.pdf';
const ENDED = 'This link has ended';
const TEXT = 'salary list ';

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  for (const method of ['log', 'error'] as const) vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => { logs.push(parts.join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); });

const fileOf = (size: number): Uint8Array<ArrayBuffer> => Uint8Array.from({ length: size }, (_, i) => TEXT.charCodeAt((i + (i >> 12)) % TEXT.length));
const newKey = () => base64UrlBytes(crypto.getRandomValues(new Uint8Array(32)));

function world(env: Record<string, unknown> = {}) {
  const t = googleChatWorld({ env: { FILES_BASE_URL: FILES, ...env } });
  const open = async (size: number, { name = NAME, key = newKey(), expiresAt = NOW + SHARED_FILE_KEPT_MS } = {}) => {
    const id = t.env.INSTALLS.newUniqueId();
    const res = await callSharedFile(t.env, id, 'open', { key, body: JSON.stringify({ name, size, expiresAt }) });
    const piece = async (n: number, bytes: Uint8Array<ArrayBuffer>, last: boolean, over = key) =>
      (await callSharedFile(t.env, id, 'piece', { key: over, query: `?n=${n}&last=${last ? 1 : 0}`, body: bytes })).status;
    return { id, hex: id.toString(), key, status: res.status, piece, url: sharedFileUrl(FILES, id.toString(), key) };
  };
  /** Opens a file and sends every piece. */
  const share = async (bytes: Uint8Array<ArrayBuffer>, options = {}) => {
    const file = await open(bytes.length, options);
    expect(file.status).toBe(200);
    for (let n = 0; n * PIECE < bytes.length; n++) expect(await file.piece(n, bytes.slice(n * PIECE, (n + 1) * PIECE), (n + 1) * PIECE >= bytes.length)).toBe(200);
    return file;
  };
  const get = (url: string) => handle(new Request(url), t.env, t.deps);
  const endedPages = async (...urls: string[]) => {
    const pages = new Set<string>();
    for (const url of urls) {
      for (const address of [url, `${url}/file`]) {
        const res = await get(address);
        expect(res.status, address).toBe(404);
        pages.add(JSON.stringify([[...res.headers], await res.text()]));
      }
    }
    expect([...pages]).toEqual([expect.stringContaining(ENDED)]);
  };
  return { ...t, open, share, get, endedPages };
}

describe('a shared file', () => {
  it('round trip: 700 KiB in three pieces come back unchanged, never as a type or an inline file', async () => {
    const t = world();
    const bytes = fileOf(700 * 1_024);
    const { url, hex } = await t.share(bytes);
    expect(t.rows(hex, 'shared_file_pieces')).toHaveLength(3);
    const res = await t.get(`${url}/file`);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
    expect(Object.fromEntries(res.headers)).toEqual({
      'cache-control': 'no-store',
      'content-disposition': `attachment; filename="Entwurf _Gr__e_ 100_.pdf"; filename*=UTF-8''Entwurf%20%22Gr%C3%B6%C3%9Fe%22%20100%25.pdf`,
      'content-length': String(bytes.length),
      'content-security-policy': "sandbox; default-src 'none'",
      'content-type': 'application/octet-stream',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex',
    });
  });

  it.each(['page.html', 'picture.svg', "it's (1)*!.zip", 'broken\ud800name\udfff.zip', '\u202egpj.exe'])('never serves a type or an inline file: %j', async (name) => {
    const t = world();
    const { url } = await t.share(fileOf(5), { name });
    const res = await t.get(`${url}/file`);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''[\w.%-]+$/);
    expect(res.headers.get('content-disposition')).not.toContain('%E2%80%AE');
  });

  it('shows a page without a byte or a script that starts the download by itself', async () => {
    const t = world();
    const { url } = await t.share(fileOf(2_516_582), { name: '<b>"plan"</b> & more.txt' });
    const res = await t.get(url);
    const page = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; style-src 'unsafe-inline'");
    expect([res.headers.get('x-robots-tag'), res.headers.get('referrer-policy'), res.headers.get('cache-control')]).toEqual(['noindex', 'no-referrer', 'no-store']);
    const download = `${new URL(url).pathname}/file`;
    expect(page).toContain(`<meta http-equiv="refresh" content="0;url=${download}">`);
    expect(page).toContain(`<a href="${download}">Download</a>`);
    expect(page).toContain('<h1>&lt;b&gt;&quot;plan&quot;&lt;/b&gt; &amp; more.txt</h1>');
    expect(page).toContain('<p>2.4 MB</p>');
    expect(page).toContain('This link works until 3 January 2027, 12:00 UTC. Everybody who has it can download the file.');
    expect(page).not.toMatch(/<script|<b>/);
    expect(page).not.toContain(TEXT.trim());
  });

  it('stores nothing readable, and logs nothing', async () => {
    const t = world();
    const file = await t.share(fileOf(PIECE + 5));
    await t.get(file.url);
    await t.get(`${file.url}/file`);
    const stored = t.stored();
    expect(stored.length).toBeGreaterThan(PIECE);
    // Long parts only: random bytes of this length hold three given letters in one run of 60.
    for (const part of ['Entwurf', '100%.pdf', TEXT, file.key, Buffer.from(file.key, 'base64url').toString('latin1')]) expect(stored).not.toContain(part);
    expect(logs).toEqual([]);
  });

  it('refuses pieces out of order, twice, after the end, of a wrong size and with another key', async () => {
    const t = world();
    const bytes = fileOf(PIECE + 5);
    const [first, second] = [bytes.slice(0, PIECE), bytes.slice(PIECE)];
    const file = await t.open(bytes.length);
    expect(await file.piece(1, second, true)).toBe(409);
    expect(await file.piece(0, first, false, newKey())).toBe(409);
    expect(await file.piece(0, first, true)).toBe(409);
    expect(await file.piece(0, fileOf(PIECE + 1), false)).toBe(400);
    expect(await file.piece(0, fileOf(0), false)).toBe(400);
    expect(await file.piece(-1, first, false)).toBe(400);
    // Two at once: only one can be the first.
    expect((await Promise.all([file.piece(0, first, false), file.piece(0, first, false)])).sort()).toEqual([200, 409]);
    await t.endedPages(file.url);
    expect(await file.piece(1, fileOf(6), true)).toBe(409);
    expect(await file.piece(1, second, false)).toBe(409);
    expect(await file.piece(1, second, true)).toBe(200);
    expect(await file.piece(2, second, true)).toBe(409);
    expect((await t.get(file.url)).status).toBe(200);

    const again = await callSharedFile(t.env, file.id, 'open', { key: file.key, body: JSON.stringify({ name: 'x', size: 5, expiresAt: NOW + 1 }) });
    expect(again.status).toBe(409);
    for (const wrong of [{ size: 0 }, { size: 5_242_881 }, { size: 1.5 }]) expect((await t.open(wrong.size)).status).toBe(400);
    expect((await t.open(5, { name: ' ' })).status).toBe(400);
    expect((await t.open(5, { expiresAt: NOW })).status).toBe(400);
    expect((await t.open(5, { key: 'short' })).status).toBe(400);
  });

  it('shows the same page for an unknown, an ended and an incomplete file and a wrong key, and makes no object', async () => {
    const t = world();
    const file = await t.share(fileOf(5));
    const half = await t.open(PIECE + 5);
    expect(await half.piece(0, fileOf(PIECE), false)).toBe(200);
    const objects = t.files().length;
    await t.endedPages(
      sharedFileUrl(FILES, 'a'.repeat(64), file.key), sharedFileUrl(FILES, 'a', 'b'), sharedFileUrl(FILES, file.hex, `${file.key}A`),
      sharedFileUrl(FILES, file.hex, newKey()), half.url,
    );
    expect(t.files()).toHaveLength(objects);

    t.clock.now = NOW + SHARED_FILE_KEPT_MS - 1;
    expect((await t.get(file.url)).status).toBe(200);
  });

  it('ends after 7 days, also before its alarm ran, and its alarm deletes every row', async () => {
    const t = world();
    const file = await t.share(fileOf(PIECE + 5));
    await t.connect(ADA, 'Ada Lovelace', ['1002']);
    const connection = () => ['install', 'allowlist', 'seen_deliveries', 'chat_routes'].map((table) => t.rows(`google-chat:${ADA}`, table));
    const before = connection();
    await t.runAlarms();
    expect((await t.get(file.url)).status).toBe(200);

    t.clock.now = NOW + SHARED_FILE_KEPT_MS;
    await t.endedPages(file.url);
    expect(t.rows(file.hex, 'shared_file')).toHaveLength(1);
    expect(await file.piece(2, fileOf(5), true)).toBe(409);
    // An alarm that runs on a connection must not delete its record, allowlist or routes as a file's alarm does.
    await t.runAlarms({ all: true });
    expect([t.rows(file.hex, 'shared_file'), t.rows(file.hex, 'shared_file_pieces')]).toEqual([[], []]);
    expect(connection()).toEqual(before);
    expect(before[0]).toHaveLength(1);
    await t.endedPages(file.url);
  });

  it('is gone after `delete`, also for a piece that is on its way', async () => {
    const t = world();
    const file = await t.share(fileOf(5));
    const running = await t.open(5);
    expect((await callSharedFile(t.env, file.id, 'delete')).status).toBe(200);
    await callSharedFile(t.env, running.id, 'delete');
    expect(await running.piece(0, fileOf(5), true)).toBe(409);
    await t.endedPages(file.url, running.url);
    expect(t.rows(file.hex, 'shared_file_pieces')).toEqual([]);
  });

  it('counts the calls of each link, and does not call trouble on our side an end', async () => {
    const keys: string[] = [];
    let success = false;
    const t = world({ INTEGRATION_LIMIT: { limit: async ({ key }: { key: string }) => (keys.push(key), { success }) } });
    const file = await t.share(fileOf(5));
    const busy = await t.get(file.url);
    expect([busy.status, busy.headers.get('retry-after')]).toEqual([429, '60']);
    expect(keys).toEqual([`google-chat-shared-file:${file.hex}`]);
    success = true;
    t.intercept.object = () => Response.json({ error: 'internal_error' }, { status: 500 });
    const trouble = await t.get(`${file.url}/file`);
    expect([trouble.status, (await trouble.text()).includes(ENDED)]).toEqual([503, false]);
  });
});

it.each([[1, '1 byte'], [812, '812 bytes'], [24_900, '24 KB'], [1_048_400, '1 MB'], [2_516_582, '2.4 MB'], [5_242_880, '5 MB']])('says %i bytes as %s', (bytes, text) => {
  expect(sizeText(bytes)).toBe(text);
});
