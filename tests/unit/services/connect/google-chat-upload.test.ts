/** PAN-8250 WI-1: the requests of Google's resumable upload, and what each answer means. */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Deps } from '../../../../services/connect/src/env.ts';
import type { ChatRest } from '../../../../services/connect/src/integrations/google-chat-rest.ts';
import { startUpload, uploadPiece } from '../../../../services/connect/src/integrations/google-chat-upload.ts';
import { CHAT_TOKEN, chatServiceAccount, SPACE } from './google-chat-harness.ts';

const PIECE = 262_144;
const START = `https://chat.googleapis.com/resumable/upload/v1/spaces/${SPACE}/attachments:upload?uploadType=resumable`;
const SESSION = `${START}&upload_id=u1`;
const FILE = { space: SPACE, name: 'fix für alle.patch', size: PIECE * 2 + 5 };
const done = (token: unknown = 'done-1') => Response.json({ attachmentDataRef: { attachmentUploadToken: token } });
const more = (range?: string) => new Response(null, { status: 308, headers: range === undefined ? {} : { Range: range } });
const opened = (location: string) => new Response(null, { status: 200, headers: { Location: location } });

let account: ChatRest['account'];
beforeAll(async () => {
  const { client_email: clientEmail, private_key: privateKey } = JSON.parse(await chatServiceAccount()) as Record<string, string>;
  account = { clientEmail, privateKey } as unknown as ChatRest['account'];
});

function google(answer: () => Response | Promise<Response>) {
  const sent: Array<{ url: string; init: RequestInit; headers: Headers }> = [];
  let tokens = 0;
  const deps: Deps = {
    now: () => Date.UTC(2026, 11, 30),
    randomBytes: (n) => new Uint8Array(n),
    fetch: (async (url: string, init: RequestInit = {}) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        tokens += 1;
        return Response.json({ access_token: CHAT_TOKEN, expires_in: 3600 });
      }
      sent.push({ url, init, headers: new Headers(init.headers) });
      return answer();
    }) as unknown as typeof fetch,
  };
  const rest: ChatRest = { deps, account, publicBaseUrl: 'https://connect.test', workspaceId: '1001' };
  return { rest, sent, tokens: () => tokens };
}
const piece = (offset: number, length: number, size = FILE.size) => ({ offset, size, bytes: new Uint8Array(length).fill(offset % 251) });

describe('startUpload', () => {
  it('names the file, its size and no type of its own, and returns the address', async () => {
    const g = google(() => opened(SESSION));
    expect(await startUpload(g.rest, FILE)).toEqual({ ok: true, session: SESSION });
    const [{ url, init, headers }] = g.sent as [(typeof g.sent)[number]];
    expect([init.method, url, init.redirect]).toEqual(['POST', START, 'manual']);
    expect(JSON.parse(String(init.body))).toEqual({ filename: FILE.name });
    expect(headers.get('authorization')).toBe(`Bearer ${CHAT_TOKEN}`);
    expect(headers.get('x-upload-content-length')).toBe(String(FILE.size));
    expect(headers.get('x-upload-content-type')).toBe('application/octet-stream');
  });

  it('takes the other host of Google', async () => {
    const session = 'https://www.googleapis.com/upload/x?upload_id=2';
    expect(await startUpload(google(() => opened(session)).rest, FILE)).toEqual({ ok: true, session });
  });

  it.each([
    'http://chat.googleapis.com/u', 'https://evil.example/u', 'https://chat.googleapis.com.evil.example/u', 'https://chat.googleapis.com:8443/u',
    'https://a:b@chat.googleapis.com/u', '/resumable/u',
  ])('takes no upload address %s', async (location) => {
    expect(await startUpload(google(() => opened(location)).rest, FILE)).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('takes no answer without an address', async () => {
    expect(await startUpload(google(() => new Response(null, { status: 200 })).rest, FILE)).toEqual({ ok: false, reason: 'unavailable' });
  });
});

describe('uploadPiece', () => {
  it('sends one piece that is the whole file', async () => {
    const g = google(() => done());
    expect(await uploadPiece(g.rest, SESSION, piece(0, 5, 5))).toEqual({ ok: true, token: 'done-1' });
    const [{ url, init, headers }] = g.sent as [(typeof g.sent)[number]];
    expect([init.method, url, init.redirect, headers.get('content-range')]).toEqual(['PUT', SESSION, 'manual', 'bytes 0-4/5']);
    expect(headers.get('authorization')).toBe(`Bearer ${CHAT_TOKEN}`);
    expect(init.body).toEqual(new Uint8Array(5));
  });

  it('sends three pieces, and only the last one brings the token', async () => {
    const answers = [more(`bytes=0-${PIECE - 1}`), more(`bytes=0-${PIECE * 2 - 1}`), done()];
    const g = google(() => answers.shift()!);
    const results = [];
    for (const [offset, length] of [[0, PIECE], [PIECE, PIECE], [PIECE * 2, 5]] as const) results.push(await uploadPiece(g.rest, SESSION, piece(offset, length)));
    expect(results).toEqual([{ ok: true, token: null }, { ok: true, token: null }, { ok: true, token: 'done-1' }]);
    expect(g.sent.map(({ headers }) => headers.get('content-range'))).toEqual([
      `bytes 0-${PIECE - 1}/${FILE.size}`, `bytes ${PIECE}-${PIECE * 2 - 1}/${FILE.size}`, `bytes ${PIECE * 2}-${PIECE * 2 + 4}/${FILE.size}`,
    ]);
  });

  it.each<[string, () => Response, number, number]>([
    ['Google has less than was sent', () => more('bytes=0-99'), 0, PIECE],
    ['Google does not say what it has', () => more(), 0, PIECE],
    ['Google wants more after the last piece', () => more(`bytes=0-${FILE.size - 1}`), PIECE * 2, 5],
    ['Google is done before the last piece', () => done(), 0, PIECE],
    ['the token is missing', () => Response.json({}), PIECE * 2, 5],
    ['the token is empty', () => done(''), PIECE * 2, 5],
    ['the answer is no JSON', () => new Response('fine'), PIECE * 2, 5],
    ['Google redirects', () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } }), 0, PIECE],
  ])('is unavailable when %s', async (_name, answer, offset, length) => {
    const g = google(answer);
    expect(await uploadPiece(g.rest, SESSION, piece(offset, length))).toEqual({ ok: false, reason: 'unavailable' });
    expect(g.sent).toHaveLength(1);
  });
});

describe('the statuses of both requests', () => {
  const both = (rest: ChatRest) => Promise.all([startUpload(rest, FILE), uploadPiece(rest, SESSION, piece(0, PIECE))]);

  it.each<[number, object]>([
    ...[400, 403, 404, 413].map((status): [number, object] => [status, { ok: false, reason: 'files_refused' }]),
    [401, { ok: false, reason: 'unavailable' }],
    [429, { ok: false, reason: 'try_later', retryAfterSeconds: 7 }],
    [500, { ok: false, reason: 'unavailable' }],
    [503, { ok: false, reason: 'unavailable' }],
  ])('%i', async (status, expected) => {
    const json = google(() => Response.json({ error: { code: status, details: [{ domain: 'chat.googleapis.com' }] } }, { status, headers: { 'Retry-After': '7' } }));
    expect(await both(json.rest)).toEqual([expected, expected]);
    // Google's upload servers do not always answer in JSON.
    const text = google(() => new Response('no', { status, headers: { 'Retry-After': '7' } }));
    expect(await both(text.rest)).toEqual([expected, expected]);
  });

  it.each([400, 403, 404, 413])('a %i about our own Google project is no refusal of files', async (status) => {
    const details = [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT', domain: 'googleapis.com' }];
    const g = google(() => Response.json({ error: { code: status, status: 'PERMISSION_DENIED', details } }, { status }));
    expect(await both(g.rest)).toEqual([{ ok: false, reason: 'unavailable' }, { ok: false, reason: 'unavailable' }]);
  });

  it('asks for a new token after a 401', async () => {
    const g = google(() => new Response(null, { status: 401 }));
    await startUpload(g.rest, FILE);
    await startUpload(g.rest, FILE);
    expect(g.tokens()).toBe(2);
  });

  it('stops after 20 seconds, also when only the body does not arrive', async () => {
    const g = google(() => new Response(new ReadableStream({}), { status: 200 }));
    // The key's signature is real work, so the token is there before the clock is faked.
    await uploadPiece(google(() => done()).rest, SESSION, piece(0, 5, 5));
    const warm = google(() => new Response(null, { status: 500 }));
    await startUpload(warm.rest, FILE);
    warm.rest.deps.fetch = g.rest.deps.fetch;
    vi.useFakeTimers();
    try {
      const pending = startUpload(warm.rest, FILE);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await pending).toEqual({ ok: false, reason: 'unavailable' });
    } finally {
      vi.useRealTimers();
    }
  });
});
