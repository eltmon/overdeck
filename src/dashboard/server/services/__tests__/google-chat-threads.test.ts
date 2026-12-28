/**
 * PAN-7718 WI-4: the Google Chat record file. What every provider's store does is tested in
 * `slack-threads.test.ts`; this is what Google Chat adds.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { emptyChatRecord } from '../chat-threads.js';
import { directRecordKey, GOOGLE_CHAT_RECORD_THREADS_MAX, GoogleChatThreadStore, spaceRecordKey, threadsWith, type GoogleChatThreadRecord } from '../google-chat-threads.js';

const NOW = 1_766_800_000_000;
const inSpace = (threads: readonly string[]): GoogleChatThreadRecord => ({
  ...emptyChatRecord({ key: spaceRecordKey('42', 'AAAA', threads.at(-1) ?? null)!, installationId: '42', requester: '42' }, NOW),
  space: 'AAAA', direct: false, threads, askedAt: NOW,
});
const inDirect = (message: string, threads: readonly string[]): GoogleChatThreadRecord => ({
  ...emptyChatRecord({ key: directRecordKey('42', 'DDDD', message), installationId: '42', requester: '42' }, NOW),
  space: 'DDDD', direct: true, threads, askedAt: NOW,
});

let directory: string;
let path: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'google-chat-threads-'));
  path = join(directory, 'records.json');
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('GoogleChatThreadStore', () => {
  it('keys a record by thread in a space, and by message in a direct message', () => {
    expect(spaceRecordKey('42', 'AAAA', 't1')).toBe('42|4-AAAA-t1');
    expect(spaceRecordKey('42', 'AAAA', null)).toBe('42|4-AAAA-');
    expect(spaceRecordKey('42', 'not a space', null)).toBeNull();
    expect(directRecordKey('42', 'DDDD', 'm1.m1')).toBe('42|dm-DDDD-m1.m1');
  });

  it('reads back the same records from a new store', async () => {
    const written = [inSpace(['t1']), inSpace([]), inDirect('m1.m1', ['t1', 't2']), inDirect('m2.m2', [])];
    const store = new GoogleChatThreadStore(() => path);
    for (const record of written) await store.update(record.key, () => record, NOW);
    for (const record of written) await expect(new GoogleChatThreadStore(() => path).get(record.key)).resolves.toEqual(record);
  });

  it('drops a record whose fields are wrong or do not fit its key', async () => {
    const good = inDirect('m1', ['t1']);
    const store = new GoogleChatThreadStore(() => path);
    await store.update(good.key, () => good, NOW);
    const file = JSON.parse(await readFile(path, 'utf8')) as { records: Record<string, object> };
    const wrong = [{ space: 7 }, { space: 'EEEE' }, { direct: 'yes' }, { direct: false }, { threads: 't1' }, { threads: [''] }, { threads: Array(21).fill('t') }, { askedAt: null }];
    wrong.forEach((change, index) => {
      const key = directRecordKey('42', 'DDDD', `bad${index}`);
      file.records[key] = { ...good, key, ...change };
    });
    await writeFile(path, JSON.stringify(file));
    expect((await new GoogleChatThreadStore(() => path).find(() => true)).map((record) => record.key)).toEqual([good.key]);
  });
});

describe('threadsWith', () => {
  it('puts the thread last, once, and keeps the newest 20', () => {
    expect(threadsWith(['t1', 't2'], 't1')).toEqual(['t2', 't1']);
    expect(threadsWith(['t1'], null)).toEqual(['t1']);
    const many = Array.from({ length: GOOGLE_CHAT_RECORD_THREADS_MAX }, (_, i) => `t${i}`);
    expect(threadsWith(many, 'new')).toEqual([...many.slice(1), 'new']);
  });
});
