/** PAN-7138: the writes of an epic, over a real temporary overdeck.db and no forge. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EpicItem, EpicItemWriteResponse, EpicMention, PullRequestSnapshot } from '@overdeck/contracts';

import type { GhPrRow } from '../../../../lib/overdeck/derived-issue-state.js';
import { addEpicItem, listAnswers, listEpicItems, MAX_FOLLOWED_ROWS_PER_EPIC, writeAnswers } from '../../../../lib/overdeck/epic-items.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import { createEpicItemCommands, type EpicItemCommandDeps } from '../epic-item-commands.js';

const NOW = Date.parse('2026-12-24T10:00:00.000Z');
const COMMIT = 'c'.repeat(40);
const pr = (number: number) => `github.com/acme/web#${number}`;
let home: string;

const snapshot = (over: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot => ({
  state: 'open', isDraft: false, title: 'MR', headBranch: 'b', baseBranch: null, reviewState: 'none', checks: 'pending', mergeable: null,
  additions: null, deletions: null, changedFiles: null, author: null, updatedAt: null, mergedAt: null, closedAt: null, syncedAt: '', ...over,
});
const ghRow = (number: number, over: Partial<GhPrRow> = {}): GhPrRow => ({
  number, url: `https://github.com/acme/web/pull/${number}`, title: `PR ${number}`, state: 'OPEN', headRefName: `branch-${number}`,
  author: { login: 'ada' }, ...over,
});

function setup(over: Partial<EpicItemCommandDeps> = {}) {
  const deps = {
    now: () => NOW,
    listProjects: async () => [{ key: 'web', config: { name: 'web', path: '/code/web', issue_prefix: 'ABC', github_repo: 'acme/web' } as ProjectConfig }],
    readPullRequest: vi.fn<EpicItemCommandDeps['readPullRequest']>(async ({ number }) => ghRow(number)),
    readMergeRequest: vi.fn<EpicItemCommandDeps['readMergeRequest']>(async () => ({ ok: true, snapshot: snapshot() })),
    gitHubPausedUntil: vi.fn<EpicItemCommandDeps['gitHubPausedUntil']>(() => null),
    candidates: vi.fn<EpicItemCommandDeps['candidates']>(() => null),
    ...over,
  };
  return { ...createEpicItemCommands({ ...deps, now: () => deps.now() }), deps };
}
const rows = () => getOverdeckDatabase().prepare('SELECT COUNT(*) AS n FROM epic_items').get<{ n: number }>()!.n;
const written = (result: { body: unknown }) => result.body as EpicItemWriteResponse;
const wait = (from: number, to: number, until = 'merged') => ({ kind: 'wait', subject: `#${from}`, target: `#${to}`, until });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7138-commands-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
});
afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('add', () => {
  it('knows an epic whose prefix two projects share (PAN-7807)', async () => {
    const shared = { issue_prefix: 'ABC', github_repo: 'acme/web', tracker: 'jira' } as const;
    const { add } = setup({ listProjects: async () => ['web', 'api'].map((key) => ({ key, config: { name: key, path: `/code/${key}`, ...shared } as ProjectConfig })) });
    expect(await add('ABC-1', { kind: 'pull-request', ref: '#12', dryRun: true })).not.toMatchObject({ status: 404, body: { code: 'unknown-epic' } });
  });

  it('shows the pull request in a dry run without a row, and then stores it with its snapshot', async () => {
    const { add, deps } = setup();
    deps.readPullRequest.mockResolvedValue(ghRow(12, { state: 'MERGED', mergedAt: '2026-12-24T09:00:00Z', mergeCommit: { oid: COMMIT } }));
    const pullRequest = {
      url: 'https://github.com/acme/web/pull/12', repository: 'acme/web', number: 12, title: 'PR 12', author: 'ada', state: 'merged',
      isDraft: false, headRef: 'branch-12', stale: false,
    };
    const body = { kind: 'pull-request', subject: 'https://github.com/Acme/Web/pull/12/files' };

    expect(await add('abc-1', { ...body, dryRun: true })).toEqual({ status: 200, body: { item: null, created: false, pullRequest } });
    expect(rows()).toBe(0);

    const result = await add('abc-1', body);
    expect(result).toEqual({
      status: 201,
      body: {
        item: { id: expect.any(Number), epicKey: 'ABC-1', kind: 'pull-request', subject: pr(12), target: null, until: null, confirmedAt: null, createdAt: '2026-12-24T10:00:00.000Z' },
        created: true, pullRequest,
      },
    });
    expect(listEpicItems('ABC-1').map((item) => [item.kind, item.snapshot?.title, item.mergeCommit])).toEqual([['pull-request', 'PR 12', COMMIT], ['kept', undefined, null]]);
  });

  it('stores every kind it takes, from each form of a pull request', async () => {
    const { add, deps } = setup();
    expect((await add('ABC-1', { kind: 'kept' })).status).toBe(201);
    expect((await add('ABC-1', { kind: 'wait', subject: 'Acme/API#3', target: 'https://gitlab.com/acme/api/-/merge_requests/7', until: 'deployed', note: 'ignored' })).status).toBe(201);
    expect((await add('ABC-1', { kind: 'optional', subject: 'abc-2' })).status).toBe(201);
    expect((await add('ABC-1', { kind: 'replaced', subject: 'ABC-3', target: 'Other/Repo#7' })).status).toBe(201);
    expect(listEpicItems('ABC-1').map(({ kind, subject, target, until }) => [kind, subject, target, until])).toEqual([
      ['kept', 'ABC-1', null, null],
      ['wait', 'github.com/acme/api#3', 'gitlab.com/acme/api!7', 'deployed'],
      ['optional', 'ABC-2', null, null],
      ['replaced', 'ABC-3', 'other/repo#7', null],
    ]);
    expect(deps.readPullRequest).not.toHaveBeenCalled();
    expect(deps.readMergeRequest).toHaveBeenCalledTimes(1);
  });

  it.each<[string, string, Record<string, unknown>, number, string]>([
    ['a malformed epic', 'ABC', { kind: 'kept' }, 400, 'invalid-epic'],
    ['an epic no project owns', 'NONE-1', { kind: 'kept' }, 404, 'unknown-epic'],
    ['no kind', 'ABC-1', {}, 400, 'invalid-kind'],
    ['an answer', 'ABC-1', { kind: 'confirmed', subject: 'ABC-2', target: '#1' }, 400, 'invalid-kind'],
    ['another epic to keep', 'ABC-1', { kind: 'kept', subject: 'ABC-2' }, 400, 'invalid-item'],
    ['no pull request', 'ABC-1', { kind: 'pull-request' }, 400, 'invalid-item'],
    ['a merge request without a host', 'ABC-1', { kind: 'pull-request', subject: 'acme/api!7' }, 400, 'invalid-item'],
    ['a GitLab project without a name', 'ABC-1', { ...wait(1, 2), subject: 'https://gitlab.com/group/.git/-/merge_requests/1' }, 400, 'invalid-item'],
    ['a GitHub repository in a group', 'ABC-1', { kind: 'pull-request', subject: 'a/b/c#7' }, 400, 'invalid-item'],
    ['a wait without until', 'ABC-1', { kind: 'wait', subject: '#1', target: '#2' }, 400, 'invalid-item'],
    ['a wait without a target', 'ABC-1', { kind: 'wait', subject: '#1', until: 'merged' }, 400, 'invalid-item'],
    ['a mark on no ticket', 'ABC-1', { kind: 'optional', subject: 'hello' }, 400, 'invalid-item'],
    ['a replacement without a target', 'ABC-1', { kind: 'replaced', subject: 'ABC-2' }, 400, 'invalid-item'],
    ['dryRun that is no boolean', 'ABC-1', { kind: 'kept', dryRun: 'yes' }, 400, 'invalid-item'],
    ['a wait on itself', 'ABC-1', { ...wait(1, 1), dryRun: true }, 400, 'itself'],
    ['a ticket that replaces itself', 'ABC-1', { kind: 'replaced', subject: 'ABC-2', target: 'abc-2' }, 400, 'itself'],
  ])('refuses %s', async (_name, epic, body, status, code) => {
    const { add, deps } = setup();
    expect(await add(epic, body)).toEqual({ status, body: { error: expect.any(String), code } });
    expect(rows()).toBe(0);
    expect(deps.readPullRequest).not.toHaveBeenCalled();
  });

  it('reads #12 only in a project with a GitHub repository', async () => {
    const { add } = setup({ listProjects: async () => [{ key: 'web', config: { name: 'web', path: '/code/web', issue_prefix: 'ABC' } as ProjectConfig }] });
    expect(await add('ABC-1', { kind: 'pull-request', subject: '#12' })).toMatchObject({ status: 400, body: { code: 'invalid-item' } });
  });

  it.each([true, false])('names the loop, and refuses the 51st followed row (dryRun %s)', async (dryRun) => {
    const { add, deps } = setup();
    await add('ABC-1', wait(1, 2));
    await add('ABC-1', wait(2, 3));
    expect(await add('ABC-1', { ...wait(3, 1), dryRun })).toEqual({
      status: 409,
      body: { code: 'loop', error: 'This closes a loop: acme/web#3 waits for acme/web#1, acme/web#1 waits for acme/web#2, acme/web#2 waits for acme/web#3' },
    });
    for (let n = 3; n <= MAX_FOLLOWED_ROWS_PER_EPIC; n += 1) addEpicItem({ epicKey: 'ABC-1', kind: 'pull-request', subject: pr(100 + n) }, NOW);
    const before = rows();
    deps.readPullRequest.mockClear();
    expect(await add('ABC-1', { kind: 'pull-request', subject: '#99', dryRun })).toMatchObject({ status: 409, body: { code: 'limit' } });
    expect(rows()).toBe(before);
    expect(deps.readPullRequest).not.toHaveBeenCalled();
  });

  it('answers the first row for the same one without a read, and changes what a wait waits for only when it is not a dry run', async () => {
    const { add, deps } = setup();
    const first = await add('ABC-1', wait(1, 2));
    deps.readPullRequest.mockClear();

    expect(await add('ABC-1', wait(1, 2))).toEqual({ status: 200, body: { ...written(first), created: false } });
    expect(written(await add('ABC-1', { ...wait(1, 2, 'deployed'), dryRun: true })).item).toMatchObject({ id: written(first).item!.id, until: 'merged' });
    expect(written(await add('ABC-1', wait(1, 2, 'deployed')))).toMatchObject({ created: false, item: { id: written(first).item!.id, until: 'deployed' }, pullRequest: { number: 2 } });
    expect(deps.readPullRequest).not.toHaveBeenCalled();
  });

  it('stores nothing for a pull request that cannot be read, or while GitHub reads are paused', async () => {
    const { add, deps } = setup();
    const body = { kind: 'pull-request', subject: '#12' };
    deps.readPullRequest.mockResolvedValue(null);
    expect(await add('ABC-1', body)).toEqual({ status: 404, body: { code: 'unreadable', error: 'acme/web#12 does not exist, or Overdeck cannot read it' } });

    deps.gitHubPausedUntil.mockReturnValueOnce(null).mockReturnValue('2026-12-24T10:30:00.000Z');
    expect(await add('ABC-1', body)).toMatchObject({ status: 503, body: { code: 'github-paused', error: expect.stringContaining('2026-12-24T10:30:00.000Z') } });
    deps.readPullRequest.mockClear();
    expect(await add('ABC-1', body)).toMatchObject({ status: 503 });
    expect(deps.readPullRequest).not.toHaveBeenCalled();
    expect(rows()).toBe(0);
  });

  it.each([
    ['not-registered', 400, 'gitlab-not-registered'], ['not-listed', 404, 'unreadable'], ['unreadable', 404, 'unreadable'],
  ] as const)('answers a merge request that is %s', async (reason, status, code) => {
    const { add, deps } = setup();
    deps.readMergeRequest.mockResolvedValue({ ok: false, reason });
    deps.gitHubPausedUntil.mockReturnValue('2026-12-24T10:30:00.000Z');
    expect(await add('ABC-1', { kind: 'pull-request', subject: 'https://git.acme.test/acme/api/-/merge_requests/7' })).toMatchObject({ status, body: { code } });
    expect(rows()).toBe(0);
  });
});

describe('confirmDeployed', () => {
  const merged = ghRow(9, { state: 'MERGED', mergedAt: '2026-12-24T09:00:00Z', mergeCommit: { oid: COMMIT } });
  async function waiting() {
    const commands = setup();
    const ids: string[] = [];
    for (const [from, until] of [[1, 'deployed'], [2, 'deployed'], [3, 'merged']] as const) {
      ids.push(String(written(await commands.add('ABC-1', wait(from, 9, until))).item!.id));
    }
    commands.deps.readPullRequest.mockClear();
    return { ...commands, ids };
  }
  const confirmed = () => listEpicItems('ABC-1').filter((item) => item.kind === 'wait').map((item) => item.confirmedAt);

  it('reads an open pull request once, and refuses while it is not merged', async () => {
    const { confirmDeployed, deps, ids } = await waiting();
    expect(await confirmDeployed('abc-1', ids[0]!, {})).toEqual({ status: 409, body: { code: 'not-merged', error: 'acme/web#9 is not merged yet' } });
    expect(deps.readPullRequest).toHaveBeenCalledTimes(1);
    expect(confirmed()).toEqual([null, null, null]);
  });

  it('confirms every deploy wait for that pull request, keeps the first time, and undo clears them', async () => {
    let now = NOW;
    const { confirmDeployed, deps, ids } = await waiting();
    const at = '2026-12-24T10:00:00.000Z';
    deps.now = () => now;
    deps.readPullRequest.mockResolvedValue(merged);
    const result = await confirmDeployed('ABC-1', ids[0]!, {});
    expect(result).toMatchObject({ status: 200, body: { item: { confirmedAt: at }, pullRequest: { state: 'merged' } } });
    expect(confirmed()).toEqual([at, at, null]);
    expect(listEpicItems('ABC-1')[0]!.mergeCommit).toBe(COMMIT);

    now += 60_000;
    expect(await confirmDeployed('ABC-1', ids[1]!, {})).toMatchObject({ status: 200, body: { item: { confirmedAt: at } } });
    expect(await confirmDeployed('ABC-1', ids[1]!, { undo: true })).toMatchObject({ status: 200, body: { item: { confirmedAt: null } } });
    expect(confirmed()).toEqual([null, null, null]);
    expect(deps.readPullRequest).toHaveBeenCalledTimes(1);
  });

  it('refuses a wait until merged, another epic\'s row and a malformed id, and changes nothing when the read fails', async () => {
    const { confirmDeployed, deps, ids } = await waiting();
    const codeOf = async (epic: string, id: string, body = {}) => {
      const result = await confirmDeployed(epic, id, body);
      return [result.status, (result.body as { code: string }).code];
    };
    expect(await codeOf('ABC-1', ids[2]!)).toEqual([400, 'not-a-deploy-wait']);
    expect(await codeOf('ABC-2', ids[0]!)).toEqual([404, 'unknown-item']);
    expect(await codeOf('ABC-1', '999')).toEqual([404, 'unknown-item']);
    for (const id of ['0', '-1', 'x', '1.5', '']) expect(await codeOf('ABC-1', id)).toEqual([400, 'invalid-item']);
    expect(await codeOf('ABC-1', ids[0]!, { undo: 'yes' })).toEqual([400, 'invalid-item']);
    deps.readPullRequest.mockResolvedValue(null);
    expect(await codeOf('ABC-1', ids[0]!)).toEqual([404, 'unreadable']);
    expect(confirmed()).toEqual([null, null, null]);
  });
});

describe('remove', () => {
  it('removes an answer through any epic, and another row only through its own', async () => {
    const { add, remove } = setup();
    const [given] = writeAnswers('ABC-1', [{ ticket: 'ABC-2', ref: pr(5), confirmed: true, snapshot: snapshot() }], NOW);
    const waitId = String(written(await add('ABC-1', wait(1, 2))).item!.id);

    expect(await remove('ABC-9', waitId)).toMatchObject({ status: 404, body: { code: 'unknown-item' } });
    expect(await remove('ABC-9', String(given!.id))).toEqual({
      status: 200,
      body: { removed: { id: given!.id, epicKey: 'ABC-1', kind: 'confirmed', subject: 'ABC-2', target: pr(5), until: null, confirmedAt: null, createdAt: '2026-12-24T10:00:00.000Z' } },
    });
    expect(listAnswers(['ABC-2'])).toEqual([]);
    expect(await remove('ABC-1', waitId)).toMatchObject({ status: 200, body: { removed: { kind: 'wait' } } });
    expect(await remove('ABC-1', waitId)).toMatchObject({ status: 404, body: { code: 'unknown-item' } });
    expect(await remove('ABC-1', 'x')).toMatchObject({ status: 400, body: { code: 'invalid-item' } });
    expect(await remove('ABC', '1')).toMatchObject({ status: 400, body: { code: 'invalid-epic' } });
  });

  it('removes kept and leaves the other rows of the epic', async () => {
    const { add, remove } = setup();
    await add('ABC-1', { kind: 'optional', subject: 'ABC-2' });
    const kept = listEpicItems('ABC-1').find((item) => item.kind === 'kept')!;
    expect((await remove('abc-1', String(kept.id))).status).toBe(200);
    expect(listEpicItems('ABC-1').map((item) => item.kind)).toEqual(['optional']);
  });
});

describe('answer', () => {
  const find = (number: number, over: Partial<EpicMention> = {}): EpicMention => ({
    url: `https://github.com/acme/web/pull/${number}`, repository: 'acme/web', number, title: `PR ${number}`, state: 'open', headRef: `branch-${number}`, author: 'ada', matchedBy: ['title'], ...over,
  });
  /** What the reader found for ABC-2, and whether it still searches. */
  const finds = (searching: boolean, ...numbers: number[]) => ({ searching, pairs: new Map(numbers.map((number) => [`ABC-2 ${pr(number)}`, find(number)])) });
  const pair = (number: number, ticket = 'ABC-2') => ({ ticket, pr: `https://github.com/acme/web/pull/${number}` });
  const itemsOf = (result: { body: unknown }) => (result.body as { items: EpicItem[] }).items;

  it('stores all answers in request order, each with what the search knew', async () => {
    const { answer, deps } = setup();
    deps.candidates.mockReturnValue(finds(false, 5, 6, 7, 8));

    const result = await answer('abc-1', { notThisTicket: [pair(7), { ticket: 'abc-2', pr: '#8' }], confirm: [pair(6), pair(5)] });

    expect(result.status).toBe(200);
    expect(itemsOf(result).map(({ epicKey, kind, subject, target }) => [epicKey, kind, subject, target])).toEqual([
      ['ABC-1', 'confirmed', 'ABC-2', pr(6)], ['ABC-1', 'confirmed', 'ABC-2', pr(5)],
      ['ABC-1', 'not-this-ticket', 'ABC-2', pr(7)], ['ABC-1', 'not-this-ticket', 'ABC-2', pr(8)],
    ]);
    expect(listAnswers(['ABC-2'])).toHaveLength(4);
    expect(listAnswers(['ABC-2'])[0]!.snapshot).toMatchObject({ title: 'PR 6', state: 'open', headBranch: 'branch-6', author: 'ada', checks: 'pending', syncedAt: '2026-12-24T10:00:00.000Z' });
    expect(deps.candidates).toHaveBeenCalledWith('ABC-1');
  });

  it.each<[string, ReturnType<EpicItemCommandDeps['candidates']>, string]>([
    ['after the search', finds(false, 5), 'not-found'],
    ['while the search runs', finds(true, 5), 'search-not-finished'],
    ['before the epic was read', null, 'search-not-finished'],
  ])('stores nothing when one pair was not found %s, and names it', async (_name, candidates, code) => {
    const { answer, deps } = setup();
    deps.candidates.mockReturnValue(candidates);
    const confirm = candidates ? [pair(5), pair(99)] : [pair(99)];
    expect(await answer('ABC-1', { confirm })).toEqual({ status: 409, body: { code, error: expect.stringContaining('acme/web#99 for ABC-2') } });
    expect(rows()).toBe(0);
  });

  it('takes a found pair while the search still runs', async () => {
    const { answer, deps } = setup();
    deps.candidates.mockReturnValue(finds(true, 5));
    expect((await answer('ABC-1', { confirm: [pair(5)] })).status).toBe(200);
  });

  it('replaces an earlier answer without a find, and keeps what was known of the pull request', async () => {
    const { answer } = setup();
    writeAnswers('ABC-9', [{ ticket: 'ABC-2', ref: pr(5), confirmed: true, snapshot: snapshot({ title: 'Known' }) }], NOW);
    const result = await answer('ABC-1', { notThisTicket: [pair(5)] });
    expect(itemsOf(result)).toEqual([expect.objectContaining({ epicKey: 'ABC-1', kind: 'not-this-ticket' })]);
    expect(listAnswers(['ABC-2']).map((item) => [item.kind, item.snapshot?.title])).toEqual([['not-this-ticket', 'Known']]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['no list', {}],
    ['empty lists', { confirm: [], notThisTicket: [] }],
    ['"all"', { confirm: 'all' }],
    ['a pair without a ticket', { confirm: [{ pr: '#5' }] }],
    ['a pair without a pull request', { confirm: [{ ticket: 'ABC-2', pr: 'hello' }] }],
    ['null as a pair', { confirm: [null] }],
    ['one pair in both lists', { confirm: [pair(5)], notThisTicket: [{ ticket: 'abc-2', pr: '#5' }] }],
    ['501 pairs', { confirm: Array.from({ length: 501 }, (_, index) => pair(index + 1)) }],
  ])('refuses %s', async (_name, body) => {
    const { answer, deps } = setup();
    deps.candidates.mockReturnValue(finds(false, 5));
    expect(await answer('ABC-1', body)).toMatchObject({ status: 400, body: { code: 'invalid-answers' } });
    expect(rows()).toBe(0);
  });
});
