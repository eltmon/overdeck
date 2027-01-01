/** PAN-7891 WI-2: a file set is loaded once, checked, survives a restart and is deleted. */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CHAT_FILE_LIMITS, type ChatFileRef } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';
import { MAX_UPLOAD_BYTES } from '../../../../lib/overdeck/conversation-message.js';
import { CHAT_FILES_KEPT_MS, chatFileKey, chatFileRefs, ChatFiles, ChatFileTryLater, hasLoadableFile, type ChatFileLoader } from '../chat-files.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from('picture')]);
const KEY = chatFileKey('google-chat', '42', 'msg:AAAA:m1');
const ref = (name: string | null, more: Partial<ChatFileRef> = {}): ChatFileRef => ({ name, type: 'image/png', size: null, ref: `ticket-${name}`, ...more });
const text = (name: string, more: Partial<ChatFileRef> = {}): ChatFileRef => ref(name, { type: 'text/plain', ...more });

let root: string;
let files: ChatFiles;
/** What the service holds, by ref; a picture by default. */
let service: Map<string, Buffer | Error>;
let asked: string[];
const loader: ChatFileLoader = async ({ ref: ticket }) => {
  asked.push(ticket!);
  const held = service.get(ticket!) ?? PNG;
  if (held instanceof Error) throw held;
  return { bytes: held };
};

beforeEach(async () => {
  root = join(await mkdtemp(join(tmpdir(), 'chat-files-')), 'chat-files');
  files = new ChatFiles({ root: () => root });
  service = new Map();
  asked = [];
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(join(root, '..'), { recursive: true, force: true });
});

describe('a file set', () => {
  it('takes the size limit of the composer', () => {
    expect(CHAT_FILE_LIMITS.fileBytes).toBe(MAX_UPLOAD_BYTES);
  });

  it('keeps the files that only the owner of the folder can read', async () => {
    const set = await files.load(KEY, [ref('a.png'), text('notes.txt')], loader);
    expect(set).toEqual({ kept: [{ n: 1, name: 'a.png', type: 'image/png', size: PNG.length }], left: [{ name: 'notes.txt', why: 'kind' }] });
    expect(files.view(KEY)).toEqual(set);
    expect((await files.read(KEY, 1))!.equals(PNG)).toBe(true);
    expect(await files.read(KEY, 2)).toBeNull();
    expect(await readdir(root)).toEqual([KEY]);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect((await stat(join(root, KEY))).mode & 0o777).toBe(0o700);
    for (const name of ['1', 'set.json']) expect((await stat(join(root, KEY, name))).mode & 0o777, name).toBe(0o600);
  });

  it('names a reason for every file that is not kept', async () => {
    service.set('ticket-gone.png', new Error('404'));
    service.set('ticket-large.png', Buffer.concat([PNG, Buffer.alloc(CHAT_FILE_LIMITS.fileBytes)]));
    service.set('ticket-empty.png', Buffer.alloc(0));
    service.set('ticket-wrong.png', Buffer.from('no picture'));
    const { kept, left } = await files.load(KEY, [
      ref('plan', { ref: null, why: 'drive' }), ref('far.png', { ref: null, why: 'external' }), ref(null, { ref: null }), ref('gone.png'), ref('large.png'),
      ref('announced.png', { size: CHAT_FILE_LIMITS.fileBytes + 1 }), ref('empty.png'), ref('wrong.png'), ref('film.mp4', { type: 'video/mp4' }), ref('.env', { type: 'text/plain' }),
    ], loader);
    expect(kept).toEqual([]);
    expect(left.map(({ name, why }) => `${name}: ${why}`)).toEqual([
      'plan: drive', 'far.png: external', 'a file: not_loaded', 'gone.png: not_loaded', 'large.png: too_big', 'announced.png: too_big',
      'empty.png: not_loaded', 'wrong.png: kind', 'film.mp4: kind', '.env: kind',
    ]);
    expect(asked).not.toContain('ticket-announced.png');
  });

  it('an incoming archive is still refused, also when its bytes are fine (PAN-8329)', async () => {
    service.set('ticket-site.zip', Buffer.from('PK'));
    const { kept, left } = await files.load(KEY, [ref('site.zip', { type: 'application/zip' })], loader);
    expect([kept, left]).toEqual([[], [{ name: 'site.zip', why: 'kind' }]]);
  });

  it('stops at ten files and at 20 MiB, and counts the files that have no ref', async () => {
    const twelve = chatFileRefs({ files: 12, fileRefs: Array.from({ length: 10 }, (_, index) => ref(`${index}.png`)) });
    const many = await files.load(KEY, twelve, loader);
    expect([many.kept.length, many.left]).toEqual([10, [{ name: 'a file', why: 'too_many' }, { name: 'a file', why: 'too_many' }]]);

    const big = Buffer.concat([PNG, Buffer.alloc(CHAT_FILE_LIMITS.fileBytes - PNG.length)]);
    for (let index = 0; index < 5; index += 1) service.set(`ticket-${index}.png`, big);
    const heavy = await files.load(chatFileKey('google-chat', '42', 'other'), Array.from({ length: 5 }, (_, index) => ref(`${index}.png`)), loader);
    expect([heavy.kept.length, heavy.left]).toEqual([4, [{ name: '4.png', why: 'too_many' }]]);
  });

  it('gives a name its extension from the kind, and a kind from the extension', async () => {
    service.set('ticket-notes', Buffer.from('hello'));
    const { kept } = await files.load(KEY, [ref('photo'), ref(null), ref('scan.png', { type: null }), ref('scan.exe'), text('notes')], loader);
    expect(kept.map(({ name, type }) => [name, type])).toEqual([
      ['photo.png', 'image/png'], ['file.png', 'image/png'], ['scan.png', 'image/png'], ['scan.exe.png', 'image/png'], ['notes.txt', 'text/plain'],
    ]);
  });

  it('knows which messages bring a file that can be loaded', () => {
    expect(hasLoadableFile({ files: 2, fileRefs: [ref('a.png')] })).toBe(true);
    expect(hasLoadableFile({ files: 1, fileRefs: [ref('plan', { ref: null, why: 'drive' })] })).toBe(false);
    expect(hasLoadableFile({ files: 1 })).toBe(false);
    expect(chatFileRefs({ files: 3 })).toEqual([]);
  });
});

describe('loading once', () => {
  it('two calls share one load, and a complete set is not loaded again after a restart', async () => {
    const [first, second] = await Promise.all([files.load(KEY, [ref('a.png')], loader), files.load(KEY, [ref('a.png')], loader)]);
    expect(second).toBe(first);
    await files.load(KEY, [ref('a.png')], loader);
    expect(asked).toEqual(['ticket-a.png']);

    const restarted = new ChatFiles({ root: () => root });
    expect(restarted.view(KEY)).toBeNull();
    expect(await restarted.load(KEY, [ref('a.png')], loader)).toEqual(first);
    expect(restarted.view(KEY)).toEqual(first);
    expect(asked).toEqual(['ticket-a.png']);
  });

  it('a restart in the middle leaves no set, so everything is loaded again', async () => {
    let release = (): void => undefined;
    const waits = new Promise<void>((resolve) => { release = resolve; });
    const slow = files.load(KEY, [ref('a.png'), ref('b.png')], async (file) => {
      if (file.name === 'b.png') await waits;
      return loader(file);
    });
    await eventually(() => expect(asked).toEqual(['ticket-a.png']));
    expect(files.view(KEY)).toBeNull();
    const restarted = new ChatFiles({ root: () => root });
    expect((await restarted.load(KEY, [ref('a.png'), ref('b.png')], loader)).kept).toHaveLength(2);
    release();
    // The slower one finds the complete set and takes it.
    expect((await slow).kept).toHaveLength(2);
    expect(await readdir(root)).toEqual([KEY]);
  });

  it('a set whose file is damaged is loaded again', async () => {
    await mkdir(join(root, KEY), { recursive: true });
    await writeFile(join(root, KEY, 'set.json'), '{"kept":');
    expect((await files.load(KEY, [ref('a.png')], loader)).kept).toHaveLength(1);
    expect(JSON.parse(await readFile(join(root, KEY, 'set.json'), 'utf8'))).toMatchObject({ kept: [{ name: 'a.png' }] });
  });

  it('a disk that takes nothing leaves every file out', async () => {
    await writeFile(root, 'a file is in the way');
    expect(await files.load(KEY, [ref('a.png'), ref('plan', { ref: null, why: 'drive' })], loader)).toEqual({ kept: [], left: [{ name: 'a.png', why: 'not_loaded' }, { name: 'plan', why: 'drive' }] });
  });
});

describe('a service that asks for time', () => {
  /** Real timers would wait for real, so `sleep` moves the clock. */
  const patient = (): { readonly files: ChatFiles; readonly slept: number[] } => {
    let clock = 0;
    const slept: number[] = [];
    return { slept, files: new ChatFiles({ root: () => root, now: () => clock, sleep: async (ms) => { slept.push(ms); clock += ms; } }) };
  };

  it('is asked three times for a file, each time after the wait it named', async () => {
    const { files: waiting, slept } = patient();
    service.set('ticket-a.png', new ChatFileTryLater(7));
    expect((await waiting.load(KEY, [ref('a.png')], loader)).left).toEqual([{ name: 'a.png', why: 'not_loaded' }]);
    expect([asked.length, slept]).toEqual([3, [7_000, 7_000]]);
  });

  it('gets no more than two minutes for a message', async () => {
    const { files: waiting, slept } = patient();
    for (const name of ['a.png', 'b.png']) service.set(`ticket-${name}`, new ChatFileTryLater(50));
    await waiting.load(KEY, [ref('a.png'), ref('b.png')], loader);
    expect(slept).toEqual([50_000, 50_000]);
    expect(asked).toEqual(['ticket-a.png', 'ticket-a.png', 'ticket-a.png', 'ticket-b.png']);
  });

  it('a later try brings the file, on a real timer', async () => {
    vi.useFakeTimers();
    let tries = 0;
    const loading = files.load(KEY, [ref('a.png')], async () => {
      tries += 1;
      if (tries === 1) throw new ChatFileTryLater(null);
      return { bytes: PNG };
    });
    await eventually(() => expect(tries).toBe(1));
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await loading).kept).toHaveLength(1);
  });
});

describe('deleting', () => {
  it('forget deletes the folder, also of a load that still runs', async () => {
    await files.load(KEY, [ref('a.png')], loader);
    await files.forget(KEY);
    expect([files.view(KEY), await readdir(root)]).toEqual([null, []]);

    let release = (): void => undefined;
    const waits = new Promise<void>((resolve) => { release = resolve; });
    void files.load(KEY, [ref('a.png'), ref('b.png')], async (file) => {
      await waits;
      return loader(file);
    });
    const forgotten = files.forget(KEY);
    release();
    await forgotten;
    expect([files.view(KEY), await readdir(root)]).toEqual([null, []]);
    // The rest of the message is not asked for any more.
    expect(asked).not.toContain('ticket-b.png');
  });

  it('sweep deletes sets after nine days, and what a stopped process left after an hour', async () => {
    const other = chatFileKey('slack', 'T1', 'msg:C1:1.1');
    await files.load(KEY, [ref('a.png')], loader);
    await files.load(other, [ref('b.png')], loader);
    await mkdir(join(root, `${other}.unfinished`));
    const old = (ms: number): Date => new Date(Date.now() - ms); // wall-clock-ok: gives a folder an age; nothing waits
    await utimes(join(root, KEY), old(CHAT_FILES_KEPT_MS + 1_000), old(CHAT_FILES_KEPT_MS + 1_000));
    await utimes(join(root, other), old(CHAT_FILES_KEPT_MS - 60_000), old(CHAT_FILES_KEPT_MS - 60_000));
    await utimes(join(root, `${other}.unfinished`), old(3_700_000), old(3_700_000));
    await files.sweep();
    expect(await readdir(root)).toEqual([other]);
    expect(files.view(KEY)).toBeNull();
  });

  it('a key that is no key reaches no file', async () => {
    expect(await files.read('../secrets', 1)).toBeNull();
    expect((await files.load('../secrets', [ref('a.png')], loader)).left).toEqual([{ name: 'a.png', why: 'not_loaded' }]);
    await files.forget('../chat-files');
    expect(asked).toEqual([]);
  });
});

describe('firstFiles', () => {
  it('names the files that are one too many for a bot', async () => {
    const { firstFiles } = await import('../chat-files.js');
    const kept = Array.from({ length: 6 }, (_, index) => ({ n: index + 1, name: `${index + 1}.txt`, type: 'text/plain', size: 1 }));
    const set = firstFiles({ kept, left: [{ name: 'big.zip', why: 'kind' }] }, 5);
    expect(set.kept.map(({ n }) => n)).toEqual([1, 2, 3, 4, 5]);
    expect(set.left).toEqual([{ name: 'big.zip', why: 'kind' }, { name: '6.txt', why: 'too_many_for_bot' }]);
  });
});
