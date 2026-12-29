/**
 * PAN-6509 WI-8: Rally progress updates. `rallyUpdates` row by row, and `RallyUpdatePoster`
 * against a real `RallyDelegationStore` on a temp path and a fake Rally that records every post.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DerivedIssueState } from '@overdeck/contracts';

import { OPEN_GATE } from '../../../../../tests/helpers/passed.js';
import { seedSharedPrefix } from '../../../../../tests/helpers/shared-prefix.js';
import { eventually } from '../../../../../tests/helpers/eventually.js';
import type { RallyArtifactResolution, RallyPost } from '../../../../lib/tracker/rally-discussion.js';
import { RallyPortError, type RallyPort } from '../factory-rally.js';
import { IntegrationLedgerStore } from '../integration-ledger.js';
import { RallyDelegationStore, type RallyRun } from '../rally-delegations.js';
import {
  RALLY_CATCH_UP_MS,
  RALLY_PAGE_SIZE,
  RALLY_TICK_MS,
  RALLY_UPDATE_MAX_ATTEMPTS,
  rallyUpdates,
  RallyUpdatePoster,
  startRallyDelegation,
  type RallyDelegationService,
  type RallyServiceDeps,
} from '../rally-delegation-service.js';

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

// ---------------------------------------------------------------------------------------------
// WI-9: the poll loop.

const WORKSPACE = '12345';
const US100_REF = '/hierarchicalrequirement/123';
const DE100_REF = '/defect/456';

/** A fake Rally feed: posts newer than `since`, oldest first, 200 per page. */
class FakeFeed implements RallyPort {
  posts: RallyPost[] = [];
  readonly calls: string[] = [];
  readonly replies: Array<{ artifactRef: string; html: string }> = [];
  failList: Error | null = null;
  failResolveOnce = new Set<string>();
  hold: Promise<void> | null = null;
  private nextId = 990_000;

  async listPosts(sinceMs: number): Promise<RallyPost[]> {
    this.calls.push(`listPosts ${sinceMs}`);
    if (this.hold) await this.hold;
    if (this.failList) throw this.failList;
    return this.posts.filter((post) => post.createdAt > sinceMs).sort((a, b) => a.createdAt - b.createdAt).slice(0, RALLY_PAGE_SIZE);
  }

  async resolveArtifact(ref: string): Promise<RallyArtifactResolution> {
    this.calls.push(`resolveArtifact ${ref}`);
    if (this.failResolveOnce.delete(ref)) throw new RallyPortError('unavailable');
    const [formattedId, objectId, type] = ref === US100_REF ? ['US100', '123', 'hierarchicalrequirement'] : ['DE100', '456', 'defect'];
    return { ok: true, artifact: { objectId, formattedId, ref, projectId: '67890', url: `https://rally1.rallydev.com/#/detail/${type}/${objectId}` } };
  }

  async projectWithin(): Promise<boolean> {
    this.calls.push('projectWithin');
    return true;
  }

  currentUser = async (): Promise<string | null> => null;
  async authorIsServerSet(): Promise<boolean> {
    this.calls.push('authorIsServerSet');
    return true;
  }

  async addPost(artifactRef: string, html: string): Promise<string> {
    this.calls.push(`addPost ${artifactRef}`);
    this.replies.push({ artifactRef, html });
    return String((this.nextId += 1));
  }
}

describe('startRallyDelegation tick (PAN-6509 WI-9)', () => {
  let dir: string;
  let feed: FakeFeed;
  let store: RallyDelegationStore;
  let ledger: IntegrationLedgerStore;
  let settings: { delegation: boolean; allowedUsers: string[] };
  let workspace: string | undefined;
  let now: number;
  let launches: string[][];
  let logs: string[];
  let settingsReads: number;
  let service: RallyDelegationService;
  let derived: Map<string, DerivedIssueState>;

  function start(extra: Partial<RallyServiceDeps> = {}): RallyDelegationService {
    service = startRallyDelegation({
      gate: OPEN_GATE,
      ledger,
      store,
      settings: async () => {
        settingsReads += 1;
        return settings;
      },
      rallyConfig: () => ({ apiKey: 'key', workspace }),
      port: () => feed,
      derivedState: (issueId) => derived.get(issueId) ?? null,
      handler: {
        resolveProject: () => ({ projectKey: 'web', projectName: 'Web', projectPath: '/projects/web', rallyProject: '/project/67890' }),
        trackerOf: () => 'rally',
        pipelineReady: () => true,
        workAgentAction: async () => 'start',
        launch: async (args) => {
          launches.push([...args]);
          return { completion: Promise.resolve() };
        },
        issueUrl: (id) => `https://overdeck.example/issues/${id}`,
      },
      now: () => now,
      log: (line) => logs.push(line),
      ...extra,
    });
    return service;
  }

  const command = (id: string, ref: string, createdAt: number): RallyPost => ({ id, text: '@overdeck start', createdAt, userId: '501', artifactRef: ref });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    dir = await mkdtemp(join(tmpdir(), 'pan-6509-poll-'));
    feed = new FakeFeed();
    store = new RallyDelegationStore(() => join(dir, 'rally-delegations.json'));
    ledger = new IntegrationLedgerStore(() => join(dir, 'delegation-ledger.json'));
    settings = { delegation: true, allowedUsers: ['501'] };
    workspace = `/workspace/${WORKSPACE}`;
    now = NOW;
    launches = [];
    logs = [];
    settingsReads = 0;
    derived = new Map();
  });
  afterEach(async () => {
    service?.stop();
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });

  it('makes no Rally call and clears the cursor when delegation is off or no workspace is configured', async () => {
    await store.setCursor({ workspaceId: WORKSPACE, floor: NOW - 1000, at: NOW });
    settings.delegation = false;
    start();
    await service.tick();
    expect(feed.calls).toEqual([]);
    await expect(store.cursor()).resolves.toBeNull();

    settings.delegation = true;
    workspace = undefined;
    await store.setCursor({ workspaceId: WORKSPACE, floor: NOW - 1000, at: NOW });
    await service.tick();
    expect(feed.calls).toEqual([]);
    await expect(store.cursor()).resolves.toBeNull();
  });

  it('acts on no earlier post on the first tick, and ignores a post older than 24 hours later on', async () => {
    feed.posts = [command('900', US100_REF, NOW - 60_000)];
    start();
    await service.tick();
    await expect(store.cursor()).resolves.toEqual({ workspaceId: WORKSPACE, floor: NOW, at: NOW });
    expect(feed.calls).toEqual([]);

    now = NOW + RALLY_TICK_MS;
    await service.tick();
    expect(launches).toEqual([]);

    // A cursor turned on long ago: a post older than the 24-hour catch-up never runs.
    await store.setCursor({ workspaceId: WORKSPACE, floor: NOW - 3 * RALLY_CATCH_UP_MS, at: NOW - 2 * RALLY_CATCH_UP_MS });
    feed.posts = [command('901', US100_REF, now - RALLY_CATCH_UP_MS - 1000)];
    await service.tick();
    expect(feed.calls).toContain(`listPosts ${now - RALLY_CATCH_UP_MS}`);
    expect(launches).toEqual([]);
  });

  it('reads a post Rally shows late through the 5-minute overlap, once', async () => {
    await store.setCursor({ workspaceId: WORKSPACE, floor: NOW - 3_600_000, at: NOW });
    start();
    feed.posts = [command('900', US100_REF, NOW - 2 * 60_000)];
    await service.tick();
    expect(launches).toEqual([['start', 'US100', '--plan', 'auto']]);
    await service.tick();
    expect(launches).toHaveLength(1);
  });

  it('holds the cursor before a post that must be read again, without acting twice on the others', async () => {
    await store.setCursor({ workspaceId: WORKSPACE, floor: NOW - 3_600_000, at: NOW - 60_000 });
    start();
    feed.posts = [command('900', US100_REF, NOW - 30_000), command('901', DE100_REF, NOW - 20_000)];
    feed.failResolveOnce.add(US100_REF);
    await service.tick();
    expect(launches).toEqual([['start', 'DE100', '--plan', 'auto']]);
    await expect(store.cursor()).resolves.toMatchObject({ at: NOW - 30_001 });

    now = NOW + RALLY_TICK_MS;
    await service.tick();
    expect(launches).toEqual([
      ['start', 'DE100', '--plan', 'auto'],
      ['start', 'US100', '--plan', 'auto'],
    ]);
    await expect(store.cursor()).resolves.toMatchObject({ at: NOW - 20_000 });
    expect(feed.replies).toHaveLength(2);
  });

  it('leaves the cursor and every run unchanged when Rally refuses the API key', async () => {
    await store.setCursor({ workspaceId: WORKSPACE, floor: NOW - 3_600_000, at: NOW - 60_000 });
    await store.startRun({ runId: '800', issueId: 'US100', projectKey: 'web', workspaceId: WORKSPACE, objectId: '123', artifactRef: US100_REF, requestedBy: '501' }, NOW - 100_000);
    const before = { cursor: await store.cursor(), runs: await store.activeRuns() };
    derived.set('US100', { issueId: 'US100', state: 'working', pr: { url: 'https://github.com/acme/web/pull/12', number: 12, reviewState: 'none', checks: 'pending', mergeable: null } } as DerivedIssueState);
    feed.posts = [command('900', DE100_REF, NOW - 30_000)];
    feed.failList = new RallyPortError('auth');
    start();
    await service.tick();
    expect(logs).toContain('[rally-delegation] - auth_failed');
    expect({ cursor: await store.cursor(), runs: await store.activeRuns() }).toEqual(before);
    expect(launches).toEqual([]);
    expect(feed.replies).toEqual([]);
  });

  it('reads a second page after a full one and moves the cursor to the newest post', async () => {
    await store.setCursor({ workspaceId: WORKSPACE, floor: NOW - 3_600_000, at: NOW - 3_000_000 });
    feed.posts = Array.from({ length: RALLY_PAGE_SIZE + 50 }, (_, i) => ({ id: String(1000 + i), text: 'note', createdAt: NOW - 2_000_000 + i, userId: '501', artifactRef: US100_REF }));
    start();
    await service.tick();
    const lists = feed.calls.filter((entry) => entry.startsWith('listPosts'));
    expect(lists).toEqual([`listPosts ${NOW - 3_000_000 - 5 * 60_000}`, `listPosts ${NOW - 2_000_000 + RALLY_PAGE_SIZE - 1}`]);
    await expect(store.cursor()).resolves.toMatchObject({ at: NOW - 2_000_000 + RALLY_PAGE_SIZE + 49 });
  });

  it('answers a start for a work item without a home with the projects to choose from, and starts nothing (PAN-7807)', async () => {
    const shared = { rally_project: '/project/67890', issue_prefixes: ['US'] };
    const cleanup = seedSharedPrefix({ web: shared, api: shared });
    try {
      await store.setCursor({ workspaceId: WORKSPACE, floor: NOW - 3_600_000, at: NOW - 3_000_000 });
      feed.posts = [command('900', US100_REF, NOW - 60_000)];
      start({ handler: { pipelineReady: () => true, workAgentAction: async () => 'start', launch: async (args) => { launches.push([...args]); return { completion: Promise.resolve() }; }, issueUrl: (id) => `https://overdeck.example/issues/${id}` } });
      await service.tick();
    } finally {
      cleanup();
    }
    expect(feed.replies).toEqual([{ artifactRef: US100_REF, html: expect.stringMatching(/did not start US100\. US100 has no home project\..* web and api\./) as string }]);
    expect(launches).toEqual([]);
    await expect(store.run('US100')).resolves.toBeNull();
  });

  it('posts the updates of the active runs of this workspace', async () => {
    await store.setCursor({ workspaceId: WORKSPACE, floor: NOW - 3_600_000, at: NOW });
    await store.startRun({ runId: '800', issueId: 'US100', projectKey: 'web', workspaceId: WORKSPACE, objectId: '123', artifactRef: US100_REF, requestedBy: '501' }, NOW);
    await store.startRun({ runId: '801', issueId: 'DE100', projectKey: 'web', workspaceId: '999', objectId: '456', artifactRef: DE100_REF, requestedBy: '501' }, NOW);
    derived.set('US100', { issueId: 'US100', state: 'working', attention: 'needs-you' } as DerivedIssueState);
    derived.set('DE100', { issueId: 'DE100', state: 'working', attention: 'needs-you' } as DerivedIssueState);
    start();
    await service.tick();
    expect(feed.replies.map((reply) => reply.artifactRef)).toEqual([US100_REF]);
  });

  it('does not start a tick while one is running, and stop() ends the interval', async () => {
    await store.setCursor({ workspaceId: WORKSPACE, floor: NOW - 3_600_000, at: NOW });
    let release!: () => void;
    feed.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    start();
    const first = service.tick();
    await eventually(() => expect(feed.calls).toHaveLength(1));
    await service.tick();
    vi.advanceTimersByTime(RALLY_TICK_MS * 2);
    expect(feed.calls).toHaveLength(1);
    release();
    await first;
    feed.hold = null;

    const reads = settingsReads;
    vi.advanceTimersByTime(RALLY_TICK_MS);
    await eventually(() => expect(settingsReads).toBeGreaterThan(reads));
    service.stop();
    const afterStop = settingsReads;
    vi.advanceTimersByTime(RALLY_TICK_MS * 3);
    await service.tick();
    expect(settingsReads).toBe(afterStop);
  });
});
