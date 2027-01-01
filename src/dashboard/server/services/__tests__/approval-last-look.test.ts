/** PAN-8410 WI-2: what keeps a message from going out by itself at the last moment. Real files; the service is a fake. */
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ForeignMessageRecord } from '../../../../lib/overdeck/foreign-message-records.js';
import { type ChosenPerson, LAST_LOOK_MS, makeLastLook, type PlacePeople, PlaceTooBig } from '../approval-last-look.js';
import { keptFiles, loaderFor } from '../chat-answer-files.js';
import { chatFileKey, ChatFiles } from '../chat-files.js';

const KEY = chatFileKey('slack', 'T1', 'answer:1');
const RULE: ChosenPerson = { personId: 'MIA', members: ['ED', 'MIA', 'OLD-GUEST'] };
const NOT_READ = 'Not sent: Overdeck could not check who can read #web now.';
const OUTSIDER =
  'Not sent: somebody from outside your organization joined #web after you switched this on. Look who is there. To let messages go out again, switch it off and on.';
const CHANGED = 'Not sent: budget.csv changed on the computer after the conversation named it. The card shows it as it was.';

let dir: string;
let files: ChatFiles;
let record: ForeignMessageRecord;
const members = vi.fn<PlacePeople['members']>();
const isOutside = vi.fn<PlacePeople['isOutside']>();
const allows = vi.fn<(payload: unknown, personId: string) => Promise<boolean>>();
const door = { account: () => 'T1', allows };

const trouble = (entry = record, rule = RULE) => makeLastLook({ people: { members, isOutside }, files }).trouble(entry, door, rule);

beforeEach(async () => {
  vi.resetAllMocks();
  allows.mockResolvedValue(true);
  members.mockResolvedValue(RULE.members);
  isOutside.mockImplementation(async (_ref, id) => id.endsWith('GUEST'));
  dir = await realpath(await mkdtemp(join(tmpdir(), 'last-look-')));
  await writeFile(join(dir, 'budget.csv'), 'a,b');
  files = new ChatFiles({ root: () => join(dir, 'chat-files') });
  const set = await files.load(KEY, [{ name: 'budget.csv', type: null, size: null, ref: join(dir, 'budget.csv') }], loaderFor('slack', [dir]));
  record = {
    door: 'slack', payload: { event: 1 }, placeKey: 'C1', placeLabel: '#web',
    context: { outgoing: { person: { id: 'MIA', name: 'Mia' } }, answerFiles: keptFiles(KEY, set) },
  } as unknown as ForeignMessageRecord;
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

it('lets a message go out when nothing changed', async () => {
  expect(await trouble()).toBeNull();
  expect(allows.mock.calls).toEqual([[{ event: 1 }, 'MIA']]);
  expect(members.mock.calls).toEqual([[{ provider: 'slack', installationId: 'T1', place: 'C1' }]]);
});

it('stops it when the person is not on the list any more, and asks for nothing else', async () => {
  allows.mockResolvedValue(false);
  expect(await trouble()).toBe('Not sent: Mia is not on your list any more.');
  expect(members).not.toHaveBeenCalled();
});

describe('who is in the place', () => {
  it('somebody from outside who joined stops it', async () => {
    members.mockResolvedValue([...RULE.members!, 'ANN', 'NEW-GUEST']);
    expect(await trouble()).toBe(OUTSIDER);
    expect(isOutside.mock.calls.map(([, id]) => id)).toEqual(['ANN', 'NEW-GUEST']);
  });

  it('a new member of the same workspace stops nothing', async () => {
    members.mockResolvedValue([...RULE.members!, 'ANN']);
    expect(await trouble()).toBeNull();
  });

  it('somebody who was there before stops nothing', async () => {
    expect(await trouble()).toBeNull();
    expect(isOutside).not.toHaveBeenCalled();
  });

  it('more than 2,000 members stop it', async () => {
    members.mockRejectedValue(new PlaceTooBig());
    expect(await trouble()).toBe('Not sent: #web has more than 2,000 members, and Overdeck cannot check so many.');
  });

  it.each([
    ['the list', () => allows.mockRejectedValue(new Error('offline'))],
    ['the members', () => members.mockRejectedValue(new Error('offline'))],
    ['one new member', () => { members.mockResolvedValue(['ANN']); isOutside.mockRejectedValue(new Error('offline')); }],
  ])('stops it when %s cannot be read', async (_what, arrange) => {
    arrange();
    expect(await trouble()).toBe(NOT_READ);
  });

  it('stops it where nobody can say who is allowed', async () => {
    expect(await makeLastLook({ people: { members, isOutside }, files }).trouble(record, { account: () => 'T1' }, RULE)).toBe(NOT_READ);
    expect(await trouble({ ...record, door: 'telegram' })).toBe(NOT_READ);
  });

  it('stops it after 30 seconds without an answer', async () => {
    vi.useFakeTimers();
    members.mockReturnValue(new Promise(() => undefined));
    const said = vi.fn();
    void trouble().then(said);
    await vi.advanceTimersByTimeAsync(LAST_LOOK_MS - 1);
    expect(said).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(said).toHaveBeenCalledWith(NOT_READ);
  });
});

describe('the files', () => {
  const path = (): string => join(dir, 'budget.csv');

  it.each<[string, () => Promise<unknown>]>([
    ['it changed on the computer', () => writeFile(path(), 'a,c')],
    ['it is gone', () => rm(path())],
    ['its copy changed', () => writeFile(join(dir, 'chat-files', KEY, '1'), 'a,c')],
    ['its copy is gone', () => rm(join(dir, 'chat-files', KEY, '1'))],
    ['the set is gone', () => files.forget(KEY)],
  ])('stops it when %s', async (_when, change) => {
    await change();
    expect(await trouble()).toBe(CHANGED);
  });

  it('a file without a checksum counts as changed, and a message without files needs none', async () => {
    const { sources: _sources, ...old } = record.context.answerFiles!;
    expect(await trouble({ ...record, context: { ...record.context, answerFiles: old } })).toBe(CHANGED);
    expect(await trouble({ ...record, context: { ...record.context, answerFiles: undefined } })).toBeNull();
  });
});
