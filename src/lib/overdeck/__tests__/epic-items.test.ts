/** PAN-7138 WI-2: the epic items door. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PullRequestSnapshot } from '@overdeck/contracts';

import {
  addEpicItem, checkEpicItem, getEpicItem, listAnswers, listEpicItems, listFollowedPullRequests, listKeptEpics,
  markFollowedStale, MAX_FOLLOWED_ROWS_PER_EPIC, removeEpicItem, setDeployConfirmed, storeFollowedRead, writeAnswers,
  type AddEpicItemResult, type NewEpicItem, type StoredEpicItem,
} from '../epic-items.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../infra.js';

const T0 = Date.parse('2026-12-24T10:00:00.000Z');
const COMMIT = 'c'.repeat(40);
const pr = (number: number) => `github.com/acme/web#${number}`;
let home: string;

const snapshot = (over: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot => ({
  state: 'open', isDraft: false, title: 'Add it', headBranch: 'abc-2', baseBranch: 'main', reviewState: 'none', checks: 'pending', mergeable: null,
  additions: null, deletions: null, changedFiles: null, author: 'ada', updatedAt: null, mergedAt: null, closedAt: null,
  syncedAt: '2026-12-24T10:00:00.000Z', ...over,
});

function added(result: AddEpicItemResult): StoredEpicItem & { created: boolean } {
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return { ...result.item, created: result.created };
}
const add = (kind: NewEpicItem['kind'], subject: string, over: Partial<NewEpicItem> = {}, now = T0) =>
  added(addEpicItem({ epicKey: 'ABC-1', kind, subject, ...over }, now));
const wait = (from: number, to: number, until: 'merged' | 'deployed' = 'merged', epicKey = 'ABC-1') =>
  add('wait', pr(from), { target: pr(to), until, epicKey, read: { snapshot: snapshot(), mergeCommit: null } });
const kindsOf = (epicKey: string) => getOverdeckDatabase()
  .prepare('SELECT kind FROM epic_items WHERE epic_key = ? ORDER BY id').all<{ kind: string }>(epicKey).map((row) => row.kind);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7138-items-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('addEpicItem', () => {
  it('stores each kind and reads it back', () => {
    add('kept', 'ABC-1');
    add('pull-request', pr(1), { read: { snapshot: snapshot(), mergeCommit: COMMIT } });
    wait(2, 3, 'deployed');
    add('optional', 'ABC-2');
    add('replaced', 'ABC-3', { target: 'ABC-7' });

    expect(listEpicItems('ABC-1').map(({ kind, subject, target, until }) => [kind, subject, target, until])).toEqual([
      ['kept', 'ABC-1', null, null],
      ['pull-request', pr(1), null, null],
      ['wait', pr(2), pr(3), 'deployed'],
      ['optional', 'ABC-2', null, null],
      ['replaced', 'ABC-3', 'ABC-7', null],
    ]);
    expect(listEpicItems('ABC-1')[1]).toMatchObject({ snapshot: snapshot(), mergeCommit: COMMIT, confirmedAt: null, createdAt: '2026-12-24T10:00:00.000Z' });
  });

  it('answers the first row for the same one; another `until` changes a wait and clears its confirmation', () => {
    const first = add('optional', 'ABC-2');
    expect(add('optional', 'ABC-2', {}, T0 + 1)).toEqual({ ...first, created: false });

    const deploy = wait(2, 3, 'deployed');
    setDeployConfirmed('ABC-1', deploy.id, T0);
    expect(wait(2, 3, 'deployed')).toMatchObject({ id: deploy.id, created: false, confirmedAt: '2026-12-24T10:00:00.000Z' });
    expect(wait(2, 3, 'merged')).toMatchObject({ id: deploy.id, created: false, until: 'merged', confirmedAt: null });
  });

  it('keeps one replacement per ticket', () => {
    add('replaced', 'ABC-2', { target: 'ABC-7' });
    add('replaced', 'ABC-2', { target: 'ABC-8' });
    expect(listEpicItems('ABC-1').filter((item) => item.kind === 'replaced').map((item) => item.target)).toEqual(['ABC-8']);
  });

  it('refuses a loop with its path, in one epic and one kind only', () => {
    wait(1, 2);
    wait(2, 9);
    wait(2, 3);
    const back: NewEpicItem = { epicKey: 'ABC-1', kind: 'wait', subject: pr(3), target: pr(1), until: 'merged' };
    const before = listEpicItems('ABC-1');

    expect(addEpicItem(back)).toEqual({ ok: false, reason: 'loop', path: [pr(3), pr(1), pr(2), pr(3)] });
    expect(checkEpicItem(back)).toMatchObject({ reason: 'loop' });
    expect(listEpicItems('ABC-1')).toEqual(before);
    expect(addEpicItem({ ...back, epicKey: 'ABC-90' })).toMatchObject({ ok: true });

    add('replaced', 'ABC-2', { target: 'ABC-3' });
    expect(addEpicItem({ epicKey: 'ABC-1', kind: 'replaced', subject: 'ABC-3', target: 'ABC-2' })).toEqual({ ok: false, reason: 'loop', path: ['ABC-3', 'ABC-2', 'ABC-3'] });
  });

  it('refuses the 51st followed row, and still stores a mark and answers an existing row', () => {
    for (let n = 1; n < MAX_FOLLOWED_ROWS_PER_EPIC; n += 1) add('pull-request', pr(n));
    wait(1, 2);
    const next: NewEpicItem = { epicKey: 'ABC-1', kind: 'pull-request', subject: pr(99) };

    expect(checkEpicItem(next)).toEqual({ ok: false, reason: 'limit' });
    expect(addEpicItem(next)).toEqual({ ok: false, reason: 'limit' });
    expect(add('optional', 'ABC-2')).toMatchObject({ created: true });
    expect(add('pull-request', pr(1))).toMatchObject({ created: false });
    expect(addEpicItem({ ...next, epicKey: 'ABC-90' })).toMatchObject({ ok: true });
  });

  it('checks without a write', () => {
    expect(checkEpicItem({ epicKey: 'ABC-1', kind: 'optional', subject: 'ABC-2' })).toBeNull();
    expect(kindsOf('ABC-1')).toEqual([]);
    const { id } = add('optional', 'ABC-2');
    expect(checkEpicItem({ epicKey: 'ABC-1', kind: 'optional', subject: 'ABC-2' })).toMatchObject({ ok: true, created: false, item: { id } });
  });
});

describe('kept', () => {
  it('comes with the first row, an answer included, and stays removed while the epic has rows', () => {
    add('optional', 'ABC-2');
    expect(kindsOf('ABC-1')).toEqual(['optional', 'kept']);
    const kept = listKeptEpics()[0]!;
    removeEpicItem('ABC-1', kept.id);
    add('optional', 'ABC-3');
    expect(kindsOf('ABC-1')).toEqual(['optional', 'optional']);

    writeAnswers('ABC-90', [{ ticket: 'ABC-91', ref: pr(1), confirmed: true, snapshot: null }]);
    expect(kindsOf('ABC-90')).toEqual(['confirmed', 'kept']);
  });

  it('lists the newest first', () => {
    for (const [index, epicKey] of ['ABC-1', 'ABC-2', 'ABC-3'].entries()) add('kept', epicKey, { epicKey }, T0 + index);
    expect(listKeptEpics().map((item) => item.epicKey)).toEqual(['ABC-3', 'ABC-2', 'ABC-1']);
  });
});

describe('writeAnswers', () => {
  const pair = { ticket: 'ABC-2', ref: pr(5) };

  it('replaces the opposite answer of another epic with one row', () => {
    const [first] = writeAnswers('ABC-1', [{ ...pair, confirmed: true, snapshot: snapshot() }], T0);
    const [second] = writeAnswers('ABC-90', [{ ...pair, confirmed: false, snapshot: snapshot() }], T0 + 1);

    expect(listAnswers(['ABC-2', 'ABC-3'])).toEqual([second]);
    expect(second).toMatchObject({ epicKey: 'ABC-90', kind: 'not-this-ticket', subject: 'ABC-2', target: pr(5) });
    expect(second!.id).not.toBe(first!.id);
    expect(listEpicItems('ABC-1').map((item) => item.kind)).toEqual(['kept']);
  });

  it('keeps the row and id of the same answer, and its snapshot when none is given', () => {
    const [first] = writeAnswers('ABC-1', [{ ...pair, confirmed: true, snapshot: snapshot() }], T0);
    expect(writeAnswers('ABC-90', [{ ...pair, confirmed: true, snapshot: null }], T0 + 1)).toEqual([{ ...first, epicKey: 'ABC-90' }]);
    expect(kindsOf('ABC-90')).toEqual(['confirmed', 'kept']);
  });

  it('stores nothing when one answer fails', () => {
    const broken = { ...pair, ref: undefined as unknown as string, confirmed: true, snapshot: null };
    expect(() => writeAnswers('ABC-1', [{ ...pair, confirmed: true, snapshot: null }, broken])).toThrow();
    expect(kindsOf('ABC-1')).toEqual([]);
  });
});

describe('getEpicItem and removeEpicItem', () => {
  it('find an answer through any epic, and every other row only through its own', () => {
    const [answer] = writeAnswers('ABC-1', [{ ticket: 'ABC-2', ref: pr(5), confirmed: true, snapshot: null }]);
    const mark = add('optional', 'ABC-2');

    expect(getEpicItem('ABC-90', mark.id)).toBeNull();
    expect(removeEpicItem('ABC-90', mark.id)).toBeNull();
    expect(getEpicItem('ABC-90', answer!.id)).toEqual(answer);
    expect(removeEpicItem('ABC-90', answer!.id)).toEqual(answer);
    expect(removeEpicItem('ABC-90', answer!.id)).toBeNull();
    expect(removeEpicItem('ABC-1', mark.id)).toMatchObject({ id: mark.id });
  });
});

describe('setDeployConfirmed', () => {
  it('sets and clears every wait of the epic for the same deploy, and keeps the first time', () => {
    const first = wait(1, 9, 'deployed');
    const second = wait(2, 9, 'deployed');
    const merged = wait(3, 9, 'merged');
    const elsewhere = wait(1, 9, 'deployed', 'ABC-90');
    const confirmed = () => [first, second, merged, elsewhere].map(({ epicKey, id }) => getEpicItem(epicKey, id)!.confirmedAt);

    expect(setDeployConfirmed('ABC-1', first.id, T0)).toMatchObject({ id: first.id, confirmedAt: '2026-12-24T10:00:00.000Z' });
    expect(setDeployConfirmed('ABC-1', second.id, T0 + 60_000)).toMatchObject({ confirmedAt: '2026-12-24T10:00:00.000Z' });
    expect(confirmed()).toEqual(['2026-12-24T10:00:00.000Z', '2026-12-24T10:00:00.000Z', null, null]);
    setDeployConfirmed('ABC-1', second.id, null);
    expect(confirmed()).toEqual([null, null, null, null]);

    expect(setDeployConfirmed('ABC-1', merged.id, T0)).toBeNull();
    expect(setDeployConfirmed('ABC-1', elsewhere.id, T0)).toBeNull();
    expect(setDeployConfirmed('ABC-1', 9_999, T0)).toBeNull();
  });
});

describe('followed pull requests', () => {
  it('lists each once, with its epics and the least settled snapshot', () => {
    add('pull-request', pr(9), { read: { snapshot: snapshot({ state: 'merged' }), mergeCommit: COMMIT } });
    wait(1, 9);
    wait(1, 9, 'merged', 'ABC-90');
    add('optional', 'ABC-2');
    writeAnswers('ABC-1', [{ ticket: 'ABC-2', ref: pr(5), confirmed: true, snapshot: snapshot() }]);

    expect(listFollowedPullRequests()).toEqual([{ ref: pr(9), snapshot: snapshot(), epicKeys: ['ABC-1', 'ABC-90'] }]);
  });

  it('stores a read in every row that follows it, only when something changed', () => {
    const attached = add('pull-request', pr(9));
    const waiting = wait(1, 9);
    const other = wait(9, 2);
    const merged = snapshot({ state: 'merged' });

    expect(storeFollowedRead(pr(9), { snapshot: merged, mergeCommit: COMMIT })).toBe(2);
    expect(storeFollowedRead(pr(9), { snapshot: { ...merged, syncedAt: '2026-12-24T11:00:00.000Z' }, mergeCommit: null })).toBe(0);
    for (const { id } of [attached, waiting]) expect(getEpicItem('ABC-1', id)).toMatchObject({ snapshot: merged, mergeCommit: COMMIT });
    expect(getEpicItem('ABC-1', other.id)).toMatchObject({ snapshot: snapshot(), mergeCommit: null });
  });

  it('marks a failed read stale until the next good one, and reads a damaged snapshot as none', () => {
    const { id } = wait(1, 9);
    expect(markFollowedStale(pr(9))).toBe(1);
    expect(markFollowedStale(pr(9))).toBe(0);
    expect(getEpicItem('ABC-1', id)!.snapshot).toEqual({ ...snapshot(), stale: true });
    expect(storeFollowedRead(pr(9), { snapshot: snapshot(), mergeCommit: null })).toBe(1);
    expect(getEpicItem('ABC-1', id)!.snapshot).toEqual(snapshot());

    for (const damaged of ['{', 'null', '{"state":"odd"}', '7']) {
      getOverdeckDatabase().prepare('UPDATE epic_items SET snapshot_json = ? WHERE id = ?').run(damaged, id);
      expect(getEpicItem('ABC-1', id)!.snapshot).toBeNull();
      expect(markFollowedStale(pr(9))).toBe(0);
    }
  });
});
