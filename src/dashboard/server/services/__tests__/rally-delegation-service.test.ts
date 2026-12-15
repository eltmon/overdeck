/**
 * PAN-6509 WI-8: Rally progress updates. `rallyUpdates` row by row, and `RallyUpdatePoster`
 * against a real `RallyDelegationStore` on a temp path and a fake Rally that records every post.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DerivedIssueState } from '@overdeck/contracts';

import { RallyDelegationStore, type RallyRun } from '../rally-delegations.js';
import { RALLY_UPDATE_MAX_ATTEMPTS, rallyUpdates, RallyUpdatePoster } from '../rally-delegation-service.js';

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const ISSUE_URL = 'https://overdeck.example/issues/US100';
const LINK = `<a href="${ISSUE_URL}">Open US100 in Overdeck</a>`;
const PR = { url: 'https://github.com/acme/web/pull/12', number: 12, reviewState: 'none', checks: 'pending', mergeable: null } as const;
const PR_LINK = '<a href="https://github.com/acme/web/pull/12">Pull request #12</a>';

function derived(state: DerivedIssueState['state'], extra: Partial<DerivedIssueState> = {}): DerivedIssueState {
  return { issueId: 'US100', state, ...extra } as DerivedIssueState;
}

function run(extra: Partial<RallyRun> = {}): RallyRun {
  return {
    runId: '900',
    issueId: 'US100',
    projectKey: 'web',
    workspaceId: '12345',
    objectId: '123',
    artifactRef: '/hierarchicalrequirement/123',
    requestedBy: '501',
    state: 'active',
    startedAt: NOW,
    updatedAt: NOW,
    lastState: 'working',
    attentionOpen: false,
    keys: [],
    ...extra,
  };
}

const posts = (list: ReturnType<typeof rallyUpdates>) => list.map((update) => update.html);

describe('rallyUpdates (PAN-6509 WI-8)', () => {
  it('posts nothing without derived state or for a finished run', () => {
    expect(rallyUpdates(run(), null, ISSUE_URL)).toEqual([]);
    expect(rallyUpdates(run({ state: 'finished' }), derived('in-review', { pr: PR }), ISSUE_URL)).toEqual([]);
  });

  it('posts a new pull request once, and a GitLab merge request by its own name', () => {
    const updates = rallyUpdates(run(), derived('working', { pr: PR }), ISSUE_URL);
    expect(posts(updates)).toEqual([`${PR_LINK} is open for US100.`]);
    expect(updates[0]!.change(run()).keys).toEqual(['pr:https://github.com/acme/web/pull/12']);
    expect(rallyUpdates(run({ keys: ['pr:https://github.com/acme/web/pull/12'] }), derived('working', { pr: PR }), ISSUE_URL)).toEqual([]);

    const mr = { ...PR, url: 'https://gitlab.com/acme/web/-/merge_requests/7', number: 7 };
    expect(posts(rallyUpdates(run(), derived('working', { pr: mr }), ISSUE_URL))).toEqual([
      '<a href="https://gitlab.com/acme/web/-/merge_requests/7">Merge request !7</a> is open for US100.',
    ]);
  });

  it('posts one needs-a-person message per episode and closes the episode silently', () => {
    const open = rallyUpdates(run(), derived('working', { attention: 'needs-you' }), ISSUE_URL);
    expect(posts(open)).toEqual([`US100 needs a person. Answer in Overdeck. ${LINK}`]);
    expect(open[0]!.change(run()).attentionOpen).toBe(true);
    expect(rallyUpdates(run({ attentionOpen: true }), derived('working', { attention: 'needs-you' }), ISSUE_URL)).toEqual([]);
    const closed = rallyUpdates(run({ attentionOpen: true }), derived('working'), ISSUE_URL);
    expect(posts(closed)).toEqual([null]);
    expect(closed[0]!.change(run({ attentionOpen: true })).attentionOpen).toBe(false);
  });

  it('posts ready to merge once per pull request', () => {
    const updates = rallyUpdates(run({ lastState: 'ready', keys: ['pr:https://github.com/acme/web/pull/12'] }), derived('ready', { pr: PR }), ISSUE_URL);
    expect(posts(updates)).toEqual([`US100 passed review and checks and is ready to merge. ${LINK}`]);
    const marked = run({ lastState: 'ready', keys: ['pr:https://github.com/acme/web/pull/12', 'ready:https://github.com/acme/web/pull/12'] });
    expect(rallyUpdates(marked, derived('ready', { pr: PR }), ISSUE_URL)).toEqual([]);
  });

  it('posts one result when a run seen unfinished is merged or closed, and none for a run first seen merged', () => {
    const merged = rallyUpdates(run({ lastState: 'ready', keys: ['pr:https://github.com/acme/web/pull/12'] }), derived('merged', { pr: { ...PR, merged: true } }), ISSUE_URL);
    expect(posts(merged)).toEqual([`US100 is done. ${PR_LINK} is merged.`]);
    expect(merged[0]!.finish).toBe(true);
    const closedMerged = rallyUpdates(run({ lastState: 'in-review', keys: ['pr:https://github.com/acme/web/pull/12'] }), derived('closed', { pr: { ...PR, merged: true } }), ISSUE_URL);
    expect(posts(closedMerged)).toEqual([`US100 is done. ${PR_LINK} is merged.`]);
    const closed = rallyUpdates(run({ lastState: 'working' }), derived('closed'), ISSUE_URL);
    expect(posts(closed)).toEqual(['US100 was closed without a merge. Overdeck will not post more updates here.']);

    const firstSeen = rallyUpdates(run({ lastState: null, keys: ['pr:https://github.com/acme/web/pull/12'] }), derived('merged', { pr: PR }), ISSUE_URL);
    expect(posts(firstSeen)).toEqual([null]);
    expect(firstSeen[0]!.finish).toBe(true);
  });

  it('records any other change of state without a post', () => {
    const updates = rallyUpdates(run({ lastState: 'working' }), derived('in-review'), ISSUE_URL);
    expect(posts(updates)).toEqual([null]);
    expect(updates[0]!.change(run()).lastState).toBe('in-review');
  });
});

describe('RallyUpdatePoster (PAN-6509 WI-8)', () => {
  let dir: string;
  let store: RallyDelegationStore;
  let posted: Array<{ artifactRef: string; html: string }>;
  let failures: number;
  let logs: string[];
  let poster: RallyUpdatePoster;
  let nextId: number;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6509-updates-'));
    store = new RallyDelegationStore(() => join(dir, 'rally-delegations.json'));
    posted = [];
    failures = 0;
    logs = [];
    nextId = 0;
    poster = new RallyUpdatePoster({
      port: {
        addPost: async (artifactRef, html) => {
          if (failures > 0) {
            failures -= 1;
            throw new Error('rally down');
          }
          posted.push({ artifactRef, html });
          return String((nextId += 1));
        },
      },
      store,
      now: () => NOW,
      log: (line) => logs.push(line),
    });
    await store.startRun({ runId: '900', issueId: 'US100', projectKey: 'web', workspaceId: '12345', objectId: '123', artifactRef: '/hierarchicalrequirement/123', requestedBy: '501' }, NOW);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function pass(facts: DerivedIssueState): Promise<void> {
    const current = (await store.run('US100'))!;
    await poster.post(current, rallyUpdates(current, facts, ISSUE_URL));
  }

  it('posts each update once to the run artifact and records the posts as its own', async () => {
    await pass(derived('working', { pr: PR, attention: 'needs-you' }));
    await pass(derived('working', { pr: PR, attention: 'needs-you' }));
    expect(posted).toEqual([
      { artifactRef: '/hierarchicalrequirement/123', html: `${PR_LINK} is open for US100.` },
      { artifactRef: '/hierarchicalrequirement/123', html: `US100 needs a person. Answer in Overdeck. ${LINK}` },
    ]);
    await expect(store.isOwnPost('1')).resolves.toBe(true);
    await expect(store.isOwnPost('2')).resolves.toBe(true);

    // The episode ends and a new one starts: a second needs-a-person post.
    await pass(derived('working', { pr: PR }));
    await pass(derived('working', { pr: PR, attention: 'needs-you' }));
    expect(posted).toHaveLength(3);
    expect(posted[2]!.html).toContain('needs a person');
  });

  it('retries a failed post on the next pass and posts it once', async () => {
    failures = 1;
    await pass(derived('working', { pr: PR }));
    expect(posted).toEqual([]);
    expect((await store.run('US100'))!.keys).toEqual([]);
    await pass(derived('working', { pr: PR }));
    await pass(derived('working', { pr: PR }));
    expect(posted).toHaveLength(1);
    expect(logs.filter((line) => line.endsWith('retry'))).toHaveLength(1);
  });

  it('stores the mark after 20 failures and continues the pass', async () => {
    failures = RALLY_UPDATE_MAX_ATTEMPTS;
    for (let i = 0; i < RALLY_UPDATE_MAX_ATTEMPTS; i += 1) await pass(derived('in-review', { pr: PR }));
    expect(posted).toEqual([]);
    const current = (await store.run('US100'))!;
    expect(current.keys).toEqual(['pr:https://github.com/acme/web/pull/12']);
    expect(current.lastState).toBe('in-review');
    expect(logs).toContain('[rally-delegation] US100 pr gave_up');
  });

  it('posts the final result once, finishes the run, and posts nothing after it', async () => {
    await pass(derived('in-review', { pr: PR }));
    await pass(derived('merged', { pr: { ...PR, merged: true } }));
    await pass(derived('merged', { pr: { ...PR, merged: true } }));
    expect(posted.map((post) => post.html)).toEqual([`${PR_LINK} is open for US100.`, `US100 is done. ${PR_LINK} is merged.`]);
    await expect(store.run('US100')).resolves.toMatchObject({ state: 'finished', lastState: 'merged' });
  });
});
