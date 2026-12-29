/** PAN-7891 WI-2: the copies that a conversation or an agent reads, and what is left when nobody got them. */
import { mkdir, mkdtemp, readdir, readFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { afterDoor, chatFileDoors, SENT_FILES_KEPT_MS, sentFilesRoot } from '../chat-file-delivery.js';
import { chatFileKey, ChatFiles, type ChatFileSet } from '../chat-files.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from('picture')]);
const KEY = chatFileKey('google-chat', '42', 'msg:AAAA:m1');
const originalHome = process.env['OVERDECK_HOME'];

let home: string;
let files: ChatFiles;
let set: ChatFileSet;
const doors = chatFileDoors({ isRemote: async (agentId) => agentId === 'agent-far' });
const attachments = (): Promise<string[]> => readdir(join(home, 'conversation-attachments'), { recursive: true }).catch(() => []);

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'chat-file-delivery-'));
  process.env['OVERDECK_HOME'] = home;
  files = new ChatFiles();
  const bytes = new Map([['p', PNG], ['n', Buffer.from('words')]]);
  set = await files.load(
    KEY,
    [
      { name: 'Header (final).png', type: 'image/png', size: null, ref: 'p' },
      { name: 'Notes/../one.txt', type: 'text/plain', size: null, ref: 'n' },
      { name: 'plan', type: null, size: null, ref: null, why: 'drive' },
    ],
    async ({ ref }) => ({ bytes: bytes.get(ref!)! }),
  );
});
afterEach(async () => {
  if (originalHome === undefined) delete process.env['OVERDECK_HOME'];
  else process.env['OVERDECK_HOME'] = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('a new conversation', () => {
  it('gets a draft folder with both files, which undo deletes', async () => {
    const copies = await doors.toNewConversation(files, KEY, set);
    const { draftId, attachments: paths } = copies.draft;
    expect(paths).toHaveLength(2);
    for (const path of paths!) expect(path.startsWith(join(home, 'conversation-attachments', `draft-${draftId}`))).toBe(true);
    expect((await readFile(paths![0]!)).equals(PNG)).toBe(true);
    expect([copies.set, copies.below]).toEqual([set, '']);
    await copies.undo();
    expect(await attachments()).toEqual([]);
  });
});

describe('an existing conversation', () => {
  it('gets one @ line for each file in its own folder, which undo deletes again', async () => {
    const copies = await doors.toConversation(files, KEY, set, 'brave-otter');
    const lines = copies.below.split('\n').slice(1);
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line.startsWith(`@${join(home, 'conversation-attachments', 'brave-otter')}/`)).toBe(true);
    expect(await readFile(lines[1]!.slice(1), 'utf8')).toBe('words');
    expect(copies.draft).toEqual({});
    await copies.undo();
    expect(await attachments()).toEqual(['brave-otter']);
  });

  it('a file that is gone from the set is left out, and the other one still goes', async () => {
    await rm(join(home, 'chat-files', KEY, '1'));
    const copies = await doors.toConversation(files, KEY, set, 'brave-otter');
    expect(copies.set.kept.map(({ n }) => n)).toEqual([2]);
    expect(copies.set.left).toEqual([{ name: 'plan', why: 'drive' }, { name: 'Header (final).png', why: 'not_loaded' }]);
  });
});

describe('an agent', () => {
  it('gets plain paths to copies with safe names, and copies of a month ago are deleted', async () => {
    const old = join(sentFilesRoot(), 'old');
    const recent = join(sentFilesRoot(), 'recent');
    for (const [folder, age] of [[old, SENT_FILES_KEPT_MS + 1_000], [recent, SENT_FILES_KEPT_MS - 60_000]] as const) {
      await mkdir(folder, { recursive: true });
      await utimes(folder, new Date(Date.now() - age), new Date(Date.now() - age)); // wall-clock-ok: gives a folder an age; nothing waits
    }
    const copies = await doors.toAgent(files, KEY, set, 'agent-pan-1');
    const paths = copies.below.split('\n').filter((line) => line.startsWith('- ')).map((line) => line.slice(2));
    expect(paths.map((path) => path.split('/').at(-1))).toEqual(['1-headerfinal.png', '2-notesone.txt']);
    expect(copies.below).not.toContain('@');
    for (const path of paths) expect(path.startsWith(`${sentFilesRoot()}/`)).toBe(true);
    expect(await readFile(paths[1]!, 'utf8')).toBe('words');
    const folders = await readdir(sentFilesRoot());
    expect([folders.length, folders.includes('recent'), folders.includes('old')]).toEqual([2, true, false]);
    await copies.undo();
    expect(await readdir(sentFilesRoot())).toEqual(['recent']);
  });

  it('on another machine gets nothing, and every file says so', async () => {
    const copies = await doors.toAgent(files, KEY, set, 'agent-far');
    expect([copies.set.kept, copies.below]).toEqual([[], '']);
    expect(copies.set.left.map(({ name, why }) => [name, why])).toEqual([['plan', 'drive'], ['Header (final).png', 'remote'], ['Notes/../one.txt', 'remote']]);
    expect(await readdir(sentFilesRoot()).catch(() => 'none')).toBe('none');
  });
});

describe('without a file', () => {
  it('nothing is copied for any of them', async () => {
    const none: ChatFileSet = { kept: [], left: set.left };
    for (const copies of [await doors.toNewConversation(files, KEY, none), await doors.toConversation(files, KEY, none, 'brave-otter'), await doors.toAgent(files, KEY, none, 'agent-pan-1')]) {
      expect([copies.set, copies.below, copies.draft]).toEqual([none, '', {}]);
      await copies.undo();
    }
    expect(await attachments()).toEqual([]);
  });
});

describe('afterDoor', () => {
  it('leaves the pictures out when the door dropped them, and keeps the rest', () => {
    expect(afterDoor(set, { imagesDropped: 1 })).toEqual({ kept: [set.kept[1]], left: [...set.left, { name: 'Header (final).png', why: 'no_images' }] });
    for (const answer of [null, {}, { imagesDropped: 0 }]) expect(afterDoor(set, answer)).toEqual(set);
  });
});
