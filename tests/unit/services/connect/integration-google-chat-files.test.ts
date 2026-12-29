/** PAN-7891 WI-1: the files of a Google Chat message, from the event to the pieces a machine reads. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatFileRef } from '../../../../packages/contracts/src/chat-files.ts';
import { CHAT_FILE_LIMITS } from '../../../../packages/contracts/src/chat-files.ts';
import type { IntegrationChatCall } from '../../../../packages/contracts/src/connect.ts';
import { decodeDelegation } from '../../../../packages/contracts/src/factory-bridge.ts';
import { googleChatForwardBody } from '../../../../packages/contracts/src/google-chat.ts';
import { chatFileKey, chatFileRefs, ChatFiles } from '../../../../src/dashboard/server/services/chat-files.ts';
import { createGoogleChatApi } from '../../../../src/dashboard/server/services/google-chat-api.ts';
import type { IntegrationDirectoryPort } from '../../../../src/dashboard/server/services/integration-requests.ts';
import { INSTALL_PATHS } from '../../../../services/connect/src/env.ts';
import { ACCOUNT_A, ADA, BO, chatServiceAccount, CY, ENV_1, googleChatApi, googleChatWorld, messageEvent, SPACE } from './google-chat-harness.ts';

type Json = Record<string, unknown>;
const ENV_2 = '00000000-0000-4000-8000-000000000002';
const { pieceBytes, fileBytes, refChars } = CHAT_FILE_LIMITS;
const NAME = 'payroll-draft.png';
const RESOURCE = 'ClxzcGFjZXM/private+name==';
const MEDIA_PATH = 'media/ClxzcGFjZXM/private%2Bname%3D%3D';
const PICTURE = { name: `spaces/${SPACE}/messages/m/attachments/a1`, contentName: NAME, contentType: 'image/png', source: 'UPLOADED_CONTENT', attachmentDataRef: { resourceName: RESOURCE }, downloadUri: 'https://files.example/a1', thumbnailUri: 'https://files.example/t1' };
const DRIVE = { contentName: 'plan', contentType: 'application/vnd.google-apps.document', source: 'DRIVE_FILE', driveDataRef: { driveFileId: 'dr1ve' } };
/** Made at run time, so that no key-shaped text is in the repository. */
const KEYS = `k1:${Buffer.alloc(32, 7).toString('base64')}`;

let serviceAccount = '';
beforeAll(async () => { serviceAccount = await chatServiceAccount(); });

let logs: string[] = [];
let google: ReturnType<typeof googleChatApi>;
beforeEach(() => {
  logs = [];
  google = googleChatApi();
  vi.spyOn(console, 'log').mockImplementation((line: string) => { logs.push(line); });
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(google.unexpected).toEqual([]);
});

function withFiles(event: Json, attachment: unknown[]): Json {
  const { message } = (event['chat'] as { messagePayload: { message: Json } }).messagePayload;
  message['attachment'] = attachment;
  return event;
}

/** Ada and Cy are connected, and Ada has allowed Bo. `file` is what Google holds under every media name. */
async function connected({ env = {}, file = Buffer.from('picture bytes') }: { env?: Json; file?: Buffer } = {}) {
  const t = googleChatWorld({ fetch: google.fetch, env: { GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: serviceAccount, INTEGRATION_TOKEN_KEYS: KEYS, ...env } });
  await t.connect(ADA, 'Ada Lovelace', [BO]);
  await t.connect(CY, 'Cy');
  google.media.file = file;
  const chat = (call: IntegrationChatCall, { from = ADA, environmentId = ENV_1 } = {}) => t.post(`google-chat:${from}`, INSTALL_PATHS.chat, { environmentId, call }, ACCOUNT_A);
  return {
    ...t,
    chat,
    send: (event: Json, to = ADA) => t.post(`google-chat:${to}`, INSTALL_PATHS.event, { body: googleChatForwardBody(event) }),
    file: (ticket: string, offset = 0, space = SPACE, options = {}) => chat({ op: 'file', space, ticket, offset }, options),
    /** What the machine decodes from the newest event. */
    command: (installationId = ADA) => {
      const decoded = decodeDelegation(t.envelopes().at(-1), { provider: 'google-chat', installationId });
      if (!decoded.ok) throw new Error(decoded.code);
      return decoded.command;
    },
  };
}
type World = Awaited<ReturnType<typeof connected>>;

async function ticketOf(t: World, event = messageEvent(ADA), to = ADA): Promise<string> {
  expect((await t.send(withFiles(event, [PICTURE]), to)).body['outcome']).toBe('forwarded');
  return t.command(to).fileRefs![0]!.ref!;
}
const no = (error: string, retryAfterSeconds: number | null = null) => ({ status: 200, body: { ok: false, error, retryAfterSeconds } });
const mediaRequests = () => google.requests.filter((request) => request.includes(' media/'));

describe('the event (PAN-7891 AC-1)', () => {
  it.each([
    ['a mention', () => messageEvent(ADA), 'start'],
    ['a reply in direct messages', () => messageEvent(ADA, { dm: true, threadReply: true }), 'steer'],
  ])('carries the name, the kind and a ticket with %s, and nothing else of Google', async (_name, event, action) => {
    const t = await connected();
    await t.send(withFiles(event(), [PICTURE, DRIVE]));
    const command = t.command();
    expect(command).toMatchObject({ action, files: 2 });
    const [picture, drive] = command.fileRefs as readonly ChatFileRef[];
    expect(picture).toEqual({ name: NAME, type: 'image/png', size: null, ref: expect.stringMatching(/^k1\.[0-9A-Za-z+/=]+\.[0-9A-Za-z+/=]+$/) });
    expect(drive).toEqual({ name: 'plan', type: 'application/vnd.google-apps.document', size: null, ref: null, why: 'drive' });
    const sealed = JSON.stringify(t.envelopes());
    for (const part of [RESOURCE, 'attachments/', 'https://', 'dr1ve']) expect(sealed).not.toContain(part);
    expect(t.stored()).not.toMatch(/payroll|ClxzcGFj/);
  });

  it.each([['no key', undefined], ['a malformed key', 'k1:short']])('leaves the ticket out with %s, and still delivers', async (_name, keys) => {
    const t = await connected({ env: { INTEGRATION_TOKEN_KEYS: keys } });
    expect((await t.send(withFiles(messageEvent(ADA), [PICTURE]))).body['outcome']).toBe('forwarded');
    expect(t.command().fileRefs).toEqual([{ name: NAME, type: 'image/png', size: null, ref: null }]);
    expect(JSON.stringify(t.envelopes())).not.toContain(RESOURCE);
  });

  it('gives no ticket that is longer than a machine may send back', async () => {
    const t = await connected();
    await t.send(withFiles(messageEvent(ADA), [{ ...PICTURE, attachmentDataRef: { resourceName: 'r'.repeat(refChars - 10) } }]));
    expect(t.command()).toMatchObject({ files: 1, fileRefs: [{ name: NAME, ref: null }] });
  });
});

describe('the call `file` (PAN-7891 AC-2 to AC-5)', () => {
  it('returns the size and one piece from the asked offset', async () => {
    const file = Buffer.alloc(pieceBytes + 1_000, 'abcdefg');
    const t = await connected({ file });
    const ticket = await ticketOf(t);
    const first = await t.file(ticket);
    const second = await t.file(ticket, pieceBytes);
    for (const { status, body } of [first, second]) expect([status, body['ok'], (body['answer'] as Json)['size']]).toEqual([200, true, file.length]);
    const pieces = [first, second].map(({ body }) => Buffer.from(String((body['answer'] as Json)['data']), 'base64'));
    expect(pieces.map((piece) => piece.length)).toEqual([pieceBytes, 1_000]);
    expect(Buffer.concat(pieces).equals(file)).toBe(true);
    expect(mediaRequests()).toEqual([`GET ${MEDIA_PATH}`, `GET ${MEDIA_PATH}`]);
    // One frame to a machine stays below 1 MiB.
    expect(JSON.stringify(first.body).length).toBeLessThan(1_048_576);
  });

  it('refuses a changed ticket and one of another space or connection, without a request to Google', async () => {
    const t = await connected();
    const ticket = await ticketOf(t);
    await t.send(messageEvent(ADA, { space: 'OTHER' }));
    await t.send(messageEvent(CY), CY);
    const [id, iv, sealed] = ticket.split('.') as [string, string, string];
    const changed = `${id}.${iv}.${sealed.startsWith('A') ? 'B' : 'A'}${sealed.slice(1)}`;
    for (const wrong of [changed, `k2.${iv}.${sealed}`, RESOURCE.replaceAll('+', ''), 'x']) expect(await t.file(wrong), wrong).toEqual(no('unknown_message'));
    expect(await t.file(ticket, 0, 'OTHER')).toEqual(no('unknown_message'));
    expect(await t.file(ticket, 0, SPACE, { from: CY })).toEqual(no('unknown_message'));
    expect(google.requests).toEqual([]);
  });

  it('refuses another machine, and a space this connection may not read now', async () => {
    const t = await connected();
    const ticket = await ticketOf(t, messageEvent(BO, { dm: true }));
    expect(await t.file(ticket, 0, `DM-${BO}`, { environmentId: ENV_2 })).toEqual({ status: 403, body: { error: 'not_target_machine' } });
    expect(await t.file(ticket, 0, 'UNKNOWN')).toEqual(no('unknown_space'));
    await t.post(`google-chat:${ADA}`, INSTALL_PATHS.allowlist, { add: [], remove: [BO] }, ACCOUNT_A);
    expect(await t.file(ticket, 0, `DM-${BO}`)).toEqual(no('not_allowed'));
    expect(google.requests).toEqual([]);
  });

  it('returns the size of a file above 5 MiB without its bytes, and logs only the outcome', async () => {
    const t = await connected({ file: Buffer.alloc(fileBytes + 1) });
    const ticket = await ticketOf(t);
    expect(await t.file(ticket)).toEqual({ status: 200, body: { ok: true, answer: { op: 'file', size: fileBytes + 1, data: '' } } });
    google.media.file = Buffer.from('picture bytes');
    await t.file(ticket);
    await t.file('changed');
    const lines = logs.join('\n');
    expect(logs.filter((line) => line.includes('google-chat-file'))).toHaveLength(3);
    for (const part of [NAME, 'payroll', ticket, 'changed', RESOURCE, 'picture bytes', Buffer.from('picture bytes').toString('base64')]) expect(lines).not.toContain(part);
  });

  it('counts files by themselves, so a message still goes out', async () => {
    const used = new Map<string, number>();
    const limit = async ({ key }: { key: string }) => {
      used.set(key, (used.get(key) ?? 0) + 1);
      return { success: used.get(key)! <= 120 };
    };
    const t = await connected({ env: { INTEGRATION_LIMIT: { limit } } });
    const ticket = await ticketOf(t);
    for (let i = 0; i < 120; i++) expect((await t.file(ticket)).body['ok']).toBe(true);
    expect(await t.file(ticket)).toEqual(no('try_later', 60));
    expect((await t.chat({ op: 'post', postId: 'p1', space: SPACE, thread: null, viewer: null, message: { kind: 'text', text: 'Done.' } })).body['ok']).toBe(true);
  });

  it.each<[number, { status: number; body: Json }]>([
    [403, no('refused')], [404, no('unknown_message')], [429, no('try_later', 2)], [500, { status: 502, body: { error: 'upstream_unavailable' } }],
  ])('answers what Google\'s %i means, and keeps the space', async (status, expected) => {
    const t = await connected();
    const ticket = await ticketOf(t);
    google.intercept.answer = () => Response.json({ error: { code: status } }, { status });
    expect(await t.file(ticket)).toEqual(expected);
    google.intercept.answer = null;
    expect((await t.file(ticket)).body['ok']).toBe(true);
  });
});

describe('from the event to the machine', () => {
  it('a picture and a Drive file are forwarded, decoded and loaded: one is kept, one is left out as drive', async () => {
    const picture = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(pieceBytes + 5, 'pixels')]);
    const t = await connected({ file: picture });
    await t.send(withFiles(messageEvent(ADA), [PICTURE, DRIVE]));
    const command = t.command();

    /** The machine's own client; the Worker's code answers its frames. */
    const handlers = new Set<(frame: never) => void>();
    const directory: IntegrationDirectoryPort = {
      isOnline: () => true,
      send(frame) {
        if (frame.type !== 'integration-chat') return false;
        void t.chat(frame.call, { from: frame.workspaceId }).then(({ body }) => {
          for (const handler of [...handlers]) handler({ type: 'integration-chat-result', requestId: frame.requestId, ...body } as never);
        });
        return true;
      },
      on(type, handler) {
        if (type === 'integration-chat-result') handlers.add(handler as (frame: never) => void);
        return () => handlers.delete(handler as (frame: never) => void);
      },
    };
    const api = createGoogleChatApi({ directory });
    const root = await mkdtemp(join(tmpdir(), 'chat-file-ref-'));
    try {
      const files = new ChatFiles({ root: () => join(root, 'chat-files') });
      const key = chatFileKey('google-chat', command.installationId, command.event.id);
      const set = await files.load(key, chatFileRefs(command), async ({ ref }) => ({ bytes: (await api.file(ADA, SPACE, ref!))! }));
      expect(set).toEqual({ kept: [{ n: 1, name: NAME, type: 'image/png', size: picture.length }], left: [{ name: 'plan', why: 'drive' }] });
      expect((await files.read(key, 1))!.equals(picture)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
