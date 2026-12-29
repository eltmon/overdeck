/**
 * PAN-6509: the Rally delegation handler against a real `RallyDelegationStore` and a real
 * `IntegrationLedgerStore` on temp paths, a fake Rally port that records every call, and a fake
 * launcher whose `completion` each test settles by hand. No real process, network or projects.yaml
 * is touched.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OPEN_GATE } from '../../../../../tests/helpers/passed.js';
import { usersHomeInUse } from '../../../../../tests/helpers/users-home.js';
import { currentGitHubEvent } from '../../../../lib/github-quota/event.js';
import { currentNetworkLane } from '../../../../lib/network/network-call.js';
import { decodeDelegation, type DerivedIssueState } from '@overdeck/contracts';

import type { RallyArtifact, RallyArtifactResolution, RallyPost } from '../../../../lib/tracker/rally-discussion.js';
import type { WorkAgentAction } from '../delegation-agents.js';
import {
  delegateRally,
  parseRallyCommand,
  rallyPipelineReady,
  rallyReplyText,
  RallyPortError,
  RallyRuntime,
  receiveRallyPost,
  type RallyDelegationDeps,
  type RallyPort,
  type RallyReplyCase,
  type ResolvedRallyProject,
} from '../factory-rally.js';
import { IntegrationLedgerStore } from '../integration-ledger.js';
import { RallyDelegationStore } from '../rally-delegations.js';
import { startRallyDelegation, type RallyDelegationService } from '../rally-delegation-service.js';

const NOW = Date.UTC(2026, 12 - 1, 15, 12, 0, 0);
const WORKSPACE = '12345';
const BOUND_PROJECT = '67890';
const DASHBOARD = 'https://overdeck.example';

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(error: Error): void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function artifact(formattedId: string, objectId: string, type: string, projectId = BOUND_PROJECT): RallyArtifact {
  return {
    objectId,
    formattedId,
    ref: `/${type}/${objectId}`,
    projectId,
    url: `https://rally1.rallydev.com/#/detail/${type}/${objectId}`,
  };
}

const US100 = artifact('US100', '123', 'hierarchicalrequirement');
const DE100 = artifact('DE100', '456', 'defect');

/** A fake Rally: artifacts by ref, a project tree, the author check, and a log of every post. */
class FakeRally implements RallyPort {
  readonly artifacts = new Map<string, RallyArtifactResolution>();
  /** Child project ObjectID → parent ObjectID. */
  readonly parents = new Map<string, string>([['70000', BOUND_PROJECT]]);
  readonly posts: Array<{ readonly artifactRef: string; readonly html: string; readonly id: string }> = [];
  readonly calls: string[] = [];
  feed: RallyPost[] = [];
  serverSetAuthor = true;
  failNext: Partial<Record<keyof RallyPort, Error>> = {};
  private nextPostId = 990_000;

  constructor() {
    for (const item of [US100, DE100]) this.artifacts.set(item.ref, { ok: true, artifact: item });
  }

  private call(name: keyof RallyPort, detail = ''): void {
    this.calls.push(detail ? `${name} ${detail}` : name);
    const failure = this.failNext[name];
    if (failure) {
      delete this.failNext[name];
      throw failure;
    }
  }

  async listPosts(sinceMs: number): Promise<RallyPost[]> {
    this.call('listPosts', String(sinceMs));
    return this.feed.filter((post) => post.createdAt > sinceMs);
  }

  async resolveArtifact(ref: string): Promise<RallyArtifactResolution> {
    this.call('resolveArtifact', ref);
    return this.artifacts.get(ref) ?? { ok: false, reason: 'not_found' };
  }

  async projectWithin(projectId: string, rootId: string): Promise<boolean> {
    this.call('projectWithin', `${projectId} ${rootId}`);
    let current: string | undefined = projectId;
    for (let level = 0; level <= 20 && current !== undefined; level += 1) {
      if (current === rootId) return true;
      current = this.parents.get(current);
    }
    return false;
  }

  currentUser = async (): Promise<string | null> => null;
  async authorIsServerSet(): Promise<boolean> {
    this.call('authorIsServerSet');
    return this.serverSetAuthor;
  }

  async addPost(artifactRef: string, html: string): Promise<string> {
    this.call('addPost', artifactRef);
    const id = String((this.nextPostId += 1));
    this.posts.push({ artifactRef, html, id });
    return id;
  }
}

interface Harness {
  readonly rally: FakeRally;
  readonly store: RallyDelegationStore;
  readonly ledger: IntegrationLedgerStore;
  readonly launches: Array<{ readonly args: readonly string[]; readonly cwd: string; readonly done: Deferred }>;
  readonly logs: string[];
  readonly followers: Promise<void>[];
  allowed: string[];
  actions: Map<string, WorkAgentAction>;
  projects: Map<string, ResolvedRallyProject | null>;
  ready: boolean;
  launchFails: boolean;
  now: number;
  deps: RallyDelegationDeps;
  idle(): Promise<void>;
}

function harness(dir: string, files: { store?: string; ledger?: string } = {}): Harness {
  const rally = new FakeRally();
  const store = new RallyDelegationStore(() => files.store ?? join(dir, 'rally-delegations.json'));
  const ledger = new IntegrationLedgerStore(() => files.ledger ?? join(dir, 'delegation-ledger.json'));
  const project: ResolvedRallyProject = { projectKey: 'web', projectName: 'Web <App>', projectPath: '/projects/web', rallyProject: `/project/${BOUND_PROJECT}` };
  let ids = 0;
  const h: Harness = {
    rally,
    store,
    ledger,
    launches: [],
    logs: [],
    followers: [],
    allowed: ['501'],
    actions: new Map(),
    projects: new Map([['US100', project], ['DE100', project]]),
    ready: true,
    launchFails: false,
    now: NOW,
    deps: undefined as unknown as RallyDelegationDeps,
    async idle() {
      while (h.followers.length > 0) await Promise.all(h.followers.splice(0));
    },
  };
  h.deps = {
    gate: OPEN_GATE,
    owner: async () => ({ id: null, name: null }),
    runtime: new RallyRuntime(),
    port: rally,
    store,
    ledger,
    allowedUsers: async () => h.allowed,
    resolveProject: (id) => (h.projects.has(id) ? (h.projects.get(id) ?? null) : null),
    missingHome: () => null,
    trackerOf: () => 'rally',
    pipelineReady: () => h.ready,
    workAgentAction: async (id) => h.actions.get(id) ?? 'start',
    launch: async (args, input) => {
      if (h.launchFails) throw new Error('spawn failed');
      const done = deferred();
      h.launches.push({ args, cwd: input.cwd, done });
      return { completion: done.promise };
    },
    issueUrl: (id) => `${DASHBOARD}/issues/${id}`,
    now: () => h.now,
    newId: () => `0f8fad5b-d9cb-469f-a165-${String((ids += 1)).padStart(12, '0')}`,
    log: (line) => h.logs.push(line),
    follow: (work) => h.followers.push(work),
  };
  return h;
}

const request = (item: RallyArtifact, postId = '900', actorId = '501') => ({ workspaceId: WORKSPACE, artifact: item, actorId, postId });

describe('parseRallyCommand (PAN-6509 D-4)', () => {
  it('reads @overdeck and the next word, in any case', () => {
    expect(parseRallyCommand('@overdeck start')).toEqual({ verb: 'start' });
    expect(parseRallyCommand('  @Overdeck   START please')).toEqual({ verb: 'start' });
    expect(parseRallyCommand('@overdeck start.')).toEqual({ verb: 'start' });
    expect(parseRallyCommand('@overdeck stop')).toEqual({ verb: 'stop' });
    expect(parseRallyCommand('@overdeck')).toEqual({ verb: '' });
  });

  it('is null for text that does not begin with @overdeck as a word', () => {
    expect(parseRallyCommand('@overdeckers start')).toBeNull();
    expect(parseRallyCommand('please @overdeck start')).toBeNull();
    expect(parseRallyCommand('')).toBeNull();
  });

  it('is null for every reply text Overdeck posts', () => {
    const cases: RallyReplyCase[] = [
      'started', 'resumed', 'attached', 'unsupported', 'not_allowed', 'identity_unproven', 'no_project', 'no_home',
      'wrong_project', 'pipeline_unavailable', 'agent_blocked', 'launch_failed', 'start_failed',
    ];
    for (const kind of cases) {
      const html = rallyReplyText(kind, 'US100', `${DASHBOARD}/issues/US100`, 'Web');
      expect(parseRallyCommand(html)).toBeNull();
      expect(parseRallyCommand(html.replace(/<[^>]*>/g, ''))).toBeNull();
    }
  });

  it('escapes the project name and the link in a reply', () => {
    expect(rallyReplyText('started', 'US100', `${DASHBOARD}/issues/US100?a=1&b="2"`, 'Web <App>')).toBe(
      `Overdeck started US100 in Web &lt;App&gt;. Updates appear here. <a href="${DASHBOARD}/issues/US100?a=1&amp;b=&quot;2&quot;">Open US100 in Overdeck</a>`,
    );
  });
});

describe('the replies documented in configuration/issue-trackers.mdx (PAN-6509 WI-11)', () => {
  const docsUrl = 'https://overdeck.localhost/issues/US100';
  const docsLink = `<a href="${docsUrl}">Open US100 in Overdeck</a>`;

  it('match the worked example and the refusal examples', () => {
    expect(rallyReplyText('started', 'US100', docsUrl, 'Enterprise Application')).toBe(
      `Overdeck started US100 in Enterprise Application. Updates appear here. ${docsLink}`,
    );
    expect(rallyReplyText('identity_unproven', 'US100', docsUrl)).toBe(
      `Overdeck did not start US100, because Rally does not confirm who wrote this post. Start it from the dashboard. ${docsLink}`,
    );
    expect(rallyReplyText('not_allowed', 'US100', docsUrl)).toBe(
      `Overdeck did not start US100, because this Rally user may not start work on this machine. Someone with access can start it there. ${docsLink}`,
    );
    expect(rallyReplyText('unsupported', 'US100', docsUrl)).toBe(
      `Overdeck only accepts "@overdeck start" here. Use Overdeck for anything else. ${docsLink}`,
    );
    expect(rallyReplyText('pipeline_unavailable', 'US100', docsUrl)).toBe(
      `Overdeck did not start US100, because this version cannot run Rally work items yet. ${docsLink}`,
    );
  });
});

describe('rallyPipelineReady (PAN-6509 D-9)', () => {
  it('is true for a dashed id and for a Rally id (PAN-6605)', () => {
    expect(rallyPipelineReady('PAN-1')).toBe(true);
    expect(rallyPipelineReady('US100')).toBe(true);
    expect(rallyPipelineReady('DE100')).toBe(true);
  });
});

describe('delegateRally (PAN-6509 WI-6)', () => {
  let dir: string;
  let h: Harness;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6509-factory-'));
    h = harness(dir);
  });
  afterEach(async () => {
    // Launches a test left running exit cleanly, so every follower settles.
    for (const launch of h.launches) launch.done.resolve();
    await h.idle();
    await rm(dir, { recursive: true, force: true });
  });

  it('starts an artifact in the bound project once and returns the run and the discussion target', async () => {
    const result = await delegateRally(request(US100), h.deps);
    expect(result).toEqual({
      ok: true,
      outcome: 'started',
      runRef: { issueId: 'US100', runId: '900', projectKey: 'web' },
      projectName: 'Web <App>',
      discussion: { artifactRef: '/hierarchicalrequirement/123', objectId: '123' },
    });
    expect(h.launches.map((launch) => [launch.args, launch.cwd])).toEqual([[['start', 'US100', '--plan', 'auto'], '/projects/web']]);
    expect(await h.store.run('US100')).toMatchObject({ runId: '900', state: 'active', requestedBy: '501', workspaceId: WORKSPACE });
    expect(h.rally.calls).toEqual([`projectWithin ${BOUND_PROJECT} ${BOUND_PROJECT}`]);
  });

  it('accepts an artifact in a child project of the bound one', async () => {
    const child = artifact('US100', '123', 'hierarchicalrequirement', '70000');
    expect(await delegateRally(request(child), h.deps)).toMatchObject({ ok: true, outcome: 'started' });
  });

  it.each([
    ['no_project', (x: Harness) => x.projects.set('US100', null)],
    ['no_project', (x: Harness) => x.projects.set('US100', { projectKey: 'web', projectName: 'Web', projectPath: '/p', rallyProject: null })],
    ['no_project', (x: Harness) => { x.deps = { ...x.deps, trackerOf: () => 'github' }; }],
    ['wrong_project', (x: Harness) => x.projects.set('US100', { projectKey: 'web', projectName: 'Web', projectPath: '/p', rallyProject: '/project/11111' })],
    ['pipeline_unavailable', (x: Harness) => { x.ready = false; }],
    ['agent_blocked', (x: Harness) => x.actions.set('US100', 'blocked')],
  ] as const)('refuses with %s, launches nothing and stores no run', async (reason, arrange) => {
    arrange(h);
    expect(await delegateRally(request(US100), h.deps)).toEqual({ ok: false, reason });
    expect(h.launches).toEqual([]);
    expect(await h.store.run('US100')).toBeNull();
    expect(h.rally.posts).toEqual([]);
  });

  it('resumes a stopped agent and joins a running one without a launch', async () => {
    h.actions.set('US100', 'resume');
    expect(await delegateRally(request(US100), h.deps)).toMatchObject({ ok: true, outcome: 'resumed' });
    expect(h.launches.map((launch) => launch.args)).toEqual([['resume', 'US100']]);

    h.actions.set('US100', 'running');
    const attached = await delegateRally(request(US100, '950', '502'), h.deps);
    expect(attached).toMatchObject({ ok: true, outcome: 'attached', runRef: { runId: '900' } });
    expect(h.launches).toHaveLength(1);
  });

  it('finishes the run and posts one start failure to the artifact ref when the command exits with an error', async () => {
    expect(await delegateRally(request(US100), h.deps)).toMatchObject({ ok: true, outcome: 'started' });
    h.launches[0]!.done.reject(new Error('exit 1'));
    await h.idle();
    expect(await h.store.run('US100')).toMatchObject({ state: 'finished' });
    expect(h.rally.posts).toEqual([
      { artifactRef: '/hierarchicalrequirement/123', html: rallyReplyText('start_failed', 'US100', `${DASHBOARD}/issues/US100`), id: '990001' },
    ]);
    expect(await h.store.isOwnPost('990001')).toBe(true);
  });

  it('posts nothing when the command succeeds, or fails after another run replaced this one', async () => {
    await delegateRally(request(US100), h.deps);
    h.launches[0]!.done.resolve();
    await h.idle();
    expect(await h.store.run('US100')).toMatchObject({ state: 'active' });

    await h.store.finishRun('US100', '900', NOW);
    await delegateRally(request(US100, '960'), h.deps);
    await h.store.finishRun('US100', '960', NOW);
    // The command of 960 still runs, so the next run joins it instead of a second launch (PAN-7892).
    expect(await delegateRally(request(US100, '970'), h.deps)).toMatchObject({ outcome: 'attached' });
    expect(h.launches).toHaveLength(2);
    h.launches[1]!.done.reject(new Error('exit 1'));
    await h.idle();
    expect(h.rally.posts).toEqual([]);
    expect(await h.store.run('US100')).toMatchObject({ runId: '970', state: 'active' });
  });

  it('finishes the run it opened when the launch itself fails', async () => {
    h.launchFails = true;
    expect(await delegateRally(request(US100), h.deps)).toEqual({ ok: false, reason: 'launch_failed' });
    expect(await h.store.run('US100')).toMatchObject({ runId: '900', state: 'finished' });
  });
});

function post(id: string, item: RallyArtifact | string, overrides: Partial<RallyPost> = {}): RallyPost {
  return {
    id,
    text: '@overdeck start',
    createdAt: NOW - 60_000,
    userId: '501',
    artifactRef: typeof item === 'string' ? item : item.ref,
    ...overrides,
  };
}

const CONTEXT = { workspaceId: WORKSPACE, floor: NOW - 3_600_000 };
const KEY = (postId: string) => `rally:${WORKSPACE}:post:${postId}`;
const url = (id: string) => `${DASHBOARD}/issues/${id}`;

describe('receiveRallyPost (PAN-6509 WI-7)', () => {
  let dir: string;
  let h: Harness;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6509-receive-'));
    h = harness(dir);
  });
  afterEach(async () => {
    for (const launch of h.launches) launch.done.resolve();
    await h.idle();
    await rm(dir, { recursive: true, force: true });
  });

  it('reads the artifact and the author as work, also in low-data mode, and an ordinary post is none (PAN-7796)', async () => {
    const seen: unknown[] = [];
    const resolveArtifact = h.rally.resolveArtifact.bind(h.rally);
    h.rally.resolveArtifact = async (ref) => {
      seen.push(currentGitHubEvent()?.kind, currentGitHubEvent()?.subject, currentNetworkLane());
      return resolveArtifact(ref);
    };
    const isOwnPost = h.store.isOwnPost.bind(h.store);
    vi.spyOn(h.store, 'isOwnPost').mockImplementation((id) => { seen.push(currentGitHubEvent()); return isOwnPost(id); });
    expect(await receiveRallyPost(post('899', US100, { text: 'thanks' }), CONTEXT, h.deps)).toBe('ignored');
    expect(await receiveRallyPost(post('900', US100), CONTEXT, h.deps)).toBe('handled');
    expect(seen).toEqual([null, 'issue-write', 'Rally post 900', 'foreground']);
  });

  it('leaves a post on an artifact of another dashboard to that dashboard, and counts it as handled (PAN-7850)', async () => {
    const restore = usersHomeInUse();
    try {
      expect(await receiveRallyPost(post('900', US100), CONTEXT, h.deps)).toBe('handled');
      await h.idle();
      expect(h.rally.posts).toEqual([]);
      expect(h.launches).toEqual([]);
    } finally {
      restore();
    }
  });

  it('rally applies the configured behavior', async () => {
    // (a) US100 and DE100 share the number 100: two issues, two runs, each reply on its own artifact.
    expect(await receiveRallyPost(post('900', US100), CONTEXT, h.deps)).toBe('handled');
    expect(await receiveRallyPost(post('901', DE100), CONTEXT, h.deps)).toBe('handled');
    expect(h.launches.map((launch) => launch.args)).toEqual([
      ['start', 'US100', '--plan', 'auto'],
      ['start', 'DE100', '--plan', 'auto'],
    ]);
    const us = await h.store.run('US100');
    const de = await h.store.run('DE100');
    expect(us).toMatchObject({ runId: '900', objectId: '123', artifactRef: '/hierarchicalrequirement/123' });
    expect(de).toMatchObject({ runId: '901', objectId: '456', artifactRef: '/defect/456' });
    expect(h.rally.posts.map(({ artifactRef, html }) => ({ artifactRef, html }))).toEqual([
      { artifactRef: '/hierarchicalrequirement/123', html: rallyReplyText('started', 'US100', url('US100'), 'Web <App>') },
      { artifactRef: '/defect/456', html: rallyReplyText('started', 'DE100', url('DE100'), 'Web <App>') },
    ]);
    expect(h.rally.posts[0]!.html).toContain('Web &lt;App&gt;');

    // (b) The same post again, also through a new ledger and store on the same files: nothing happens.
    h.rally.calls.length = 0;
    expect(await receiveRallyPost(post('900', US100), CONTEXT, h.deps)).toBe('ignored');
    const restarted = harness(dir);
    restarted.rally.calls.length = 0;
    expect(await receiveRallyPost(post('900', US100), CONTEXT, restarted.deps)).toBe('ignored');
    expect(h.rally.calls).toEqual([]);
    expect(restarted.rally.calls).toEqual([]);
    expect(h.launches).toHaveLength(2);
    expect(restarted.launches).toEqual([]);
    expect(h.rally.posts).toHaveLength(2);

    // (c) Access revoked: the author leaves allowed_users. A new post starts nothing and is answered once.
    h.allowed = [];
    expect(await receiveRallyPost(post('902', US100), CONTEXT, h.deps)).toBe('handled');
    expect(await receiveRallyPost(post('902', US100), CONTEXT, h.deps)).toBe('ignored');
    expect(h.launches).toHaveLength(2);
    expect(await h.store.run('US100')).toEqual(us);
    expect(await h.store.run('DE100')).toEqual(de);
    expect(h.rally.posts.slice(2).map(({ artifactRef, html }) => ({ artifactRef, html }))).toEqual([
      { artifactRef: '/hierarchicalrequirement/123', html: rallyReplyText('not_allowed', 'US100', url('US100')) },
    ]);

    // (d) An ambiguous or deleted artifact: no launch, no run, no ledger key and no reply.
    h.allowed = ['501'];
    h.rally.artifacts.set('/hierarchicalrequirement/777', { ok: false, reason: 'ambiguous' });
    expect(await receiveRallyPost(post('903', '/hierarchicalrequirement/777'), CONTEXT, h.deps)).toBe('handled');
    expect(await receiveRallyPost(post('904', '/defect/888'), CONTEXT, h.deps)).toBe('handled');
    expect(h.launches).toHaveLength(2);
    expect(h.rally.posts).toHaveLength(3);
    expect((await h.store.activeRuns()).map((run) => run.issueId).sort()).toEqual(['DE100', 'US100']);
    const seen = (await h.ledger.snapshot()).ledger.seen;
    expect(Object.keys(seen).sort()).toEqual([KEY('900'), KEY('901'), KEY('902')]);
    expect(h.logs).toContain('[rally-delegation] 903 artifact_ambiguous');
    expect(h.logs).toContain('[rally-delegation] 904 artifact_not_found');
  });

  it('returns retry with no ledger key when Rally fails before the claim', async () => {
    h.rally.failNext.resolveArtifact = new RallyPortError('unavailable');
    expect(await receiveRallyPost(post('900', US100), CONTEXT, h.deps)).toBe('retry');
    h.rally.failNext.authorIsServerSet = new RallyPortError('auth');
    expect(await receiveRallyPost(post('900', US100), CONTEXT, h.deps)).toBe('retry');
    expect((await h.ledger.snapshot()).ledger.seen).toEqual({});
    expect(h.launches).toEqual([]);
    expect(h.rally.posts).toEqual([]);
    expect(h.logs).toEqual(['[rally-delegation] 900 unavailable', '[rally-delegation] 900 auth_failed']);

    expect(await receiveRallyPost(post('900', US100), CONTEXT, h.deps)).toBe('handled');
    expect(h.launches).toHaveLength(1);
  });

  it('releases the claim and returns retry when Rally fails inside delegateRally', async () => {
    h.rally.failNext.projectWithin = new RallyPortError('unavailable');
    expect(await receiveRallyPost(post('900', US100), CONTEXT, h.deps)).toBe('retry');
    expect((await h.ledger.snapshot()).ledger.seen).toEqual({});
    expect(await receiveRallyPost(post('900', US100), CONTEXT, h.deps)).toBe('handled');
    expect(h.launches).toHaveLength(1);
    expect(h.rally.posts).toHaveLength(1);
  });

  it('answers an unproven author, another verb and a refusal once each, with no launch', async () => {
    h.rally.serverSetAuthor = false;
    await receiveRallyPost(post('900', US100), CONTEXT, h.deps);
    h.rally.serverSetAuthor = true;
    await receiveRallyPost(post('901', US100, { text: '@overdeck stop' }), CONTEXT, h.deps);
    await receiveRallyPost(post('902', US100, { text: '@Overdeck' }), CONTEXT, h.deps);
    h.ready = false;
    await receiveRallyPost(post('903', DE100), CONTEXT, h.deps);
    expect(h.launches).toEqual([]);
    expect(await h.store.activeRuns()).toEqual([]);
    expect(h.rally.posts.map(({ artifactRef, html }) => ({ artifactRef, html }))).toEqual([
      { artifactRef: US100.ref, html: rallyReplyText('identity_unproven', 'US100', url('US100')) },
      { artifactRef: US100.ref, html: rallyReplyText('unsupported', 'US100', url('US100')) },
      { artifactRef: US100.ref, html: rallyReplyText('unsupported', 'US100', url('US100')) },
      { artifactRef: DE100.ref, html: rallyReplyText('pipeline_unavailable', 'DE100', url('DE100')) },
    ]);
  });

  it('ignores non-commands, old posts, posts without author or artifact, and its own posts, with no Rally call', async () => {
    await h.store.addOwnPost('905');
    const ignored = [
      post('900', US100, { text: 'looks good' }),
      post('901', US100, { createdAt: CONTEXT.floor - 1 }),
      post('902', US100, { createdAt: NOW - 25 * 3_600_000 }),
      post('903', US100, { userId: null }),
      post('904', US100, { artifactRef: null }),
      post('905', US100),
    ];
    for (const item of ignored) expect(await receiveRallyPost(item, CONTEXT, h.deps)).toBe('ignored');
    expect(h.rally.calls).toEqual([]);
    expect((await h.ledger.snapshot()).ledger.seen).toEqual({});
  });

  it('logs a reply that fails to post and does not retry it', async () => {
    h.rally.failNext.addPost = new RallyPortError('unavailable');
    expect(await receiveRallyPost(post('900', US100), CONTEXT, h.deps)).toBe('handled');
    expect(h.launches).toHaveLength(1);
    expect(h.rally.posts).toEqual([]);
    expect(h.logs).toContain('[rally-delegation] 900 reply_failed');
    expect(await receiveRallyPost(post('900', US100), CONTEXT, h.deps)).toBe('ignored');
  });
});

describe('Rally delegation end to end (PAN-6509 WI-10)', () => {
  let dir: string;
  let h: Harness;
  let delegation: boolean;
  let derived: Map<string, DerivedIssueState>;
  let service: RallyDelegationService | null;

  /** The service around the harness: one tick reads `h.rally.feed`; nothing but `tick()` runs it. */
  function start(ledger: Harness['deps']['ledger'] = h.ledger): RallyDelegationService {
    const { port: _port, store: _store, ledger: _ledger, allowedUsers: _allowed, now: _now, log: _log, ...handler } = h.deps;
    service = startRallyDelegation({
      gate: OPEN_GATE,
      ledger,
      store: h.store,
      settings: async () => ({ delegation, allowedUsers: h.allowed }),
      rallyConfig: () => ({ apiKey: 'key', workspace: `/workspace/${WORKSPACE}` }),
      port: () => h.rally,
      derivedState: (issueId) => derived.get(issueId) ?? null,
      handler,
      now: () => h.now,
      log: (line) => h.logs.push(line),
    });
    return service;
  }

  /** The first tick after turning delegation on only starts the cursor. */
  async function turnOn(svc: RallyDelegationService): Promise<void> {
    await svc.tick();
    h.now += 60_000;
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    dir = await mkdtemp(join(tmpdir(), 'pan-6509-e2e-'));
    h = harness(dir);
    delegation = true;
    derived = new Map();
    service = null;
  });
  afterEach(async () => {
    service?.stop();
    vi.useRealTimers();
    for (const launch of h.launches) launch.done.resolve();
    await h.idle();
    await rm(dir, { recursive: true, force: true });
  });

  it('rally preserves state on refusal or retry', async () => {
    // (a) The ledger write fails once: nothing launches or replies; the next tick acts once.
    let failApply = true;
    const flakyLedger: Harness['deps']['ledger'] = {
      apply: (result, now) => {
        if (failApply) {
          failApply = false;
          return Promise.reject(new Error('disk full'));
        }
        return h.ledger.apply(result, now);
      },
      release: (key) => h.ledger.release(key),
      snapshot: () => h.ledger.snapshot(),
    };
    const svc = start(flakyLedger);
    await turnOn(svc);
    h.rally.feed = [post('900', US100, { createdAt: h.now - 1000 })];
    await svc.tick();
    expect(h.launches).toEqual([]);
    expect(h.rally.posts).toEqual([]);
    expect(h.logs).toContain('[rally-delegation] 900 ledger_failed');
    h.now += 60_000;
    await svc.tick();
    await svc.tick();
    expect(h.launches.map((launch) => launch.args)).toEqual([['start', 'US100', '--plan', 'auto']]);
    expect(h.rally.posts.map(({ artifactRef, html }) => ({ artifactRef, html }))).toEqual([
      { artifactRef: US100.ref, html: rallyReplyText('started', 'US100', url('US100'), 'Web <App>') },
    ]);

    // (d) Overdeck's own posts, read back, cause nothing; one even begins like a command.
    const own = h.rally.posts[0]!;
    h.rally.feed.push({ id: own.id, text: own.html.replace(/<[^>]*>/g, ''), createdAt: h.now - 500, userId: '501', artifactRef: US100.ref });
    h.rally.feed.push({ id: own.id, text: '@overdeck start', createdAt: h.now - 400, userId: '501', artifactRef: US100.ref });
    h.now += 60_000;
    await svc.tick();
    expect(h.launches).toHaveLength(1);
    expect(h.rally.posts).toHaveLength(1);

    // (f) Once US100 is merged, exactly one result goes to its artifact ref over three ticks.
    const pr = { url: 'https://github.com/acme/web/pull/12', number: 12, reviewState: 'approved', checks: 'green', mergeable: true } as const;
    derived.set('US100', { issueId: 'US100', state: 'in-review', pr } as DerivedIssueState);
    await svc.tick();
    derived.set('US100', { issueId: 'US100', state: 'merged', pr: { ...pr, merged: true } } as DerivedIssueState);
    for (let i = 0; i < 3; i += 1) {
      h.now += 60_000;
      await svc.tick();
    }
    const results = h.rally.posts.filter((item) => item.html.includes('is merged'));
    expect(results.map(({ artifactRef, html }) => ({ artifactRef, html }))).toEqual([
      { artifactRef: US100.ref, html: 'US100 is done. <a href="https://github.com/acme/web/pull/12">Pull request #12</a> is merged.' },
    ]);
    expect(await h.store.run('US100')).toMatchObject({ state: 'finished' });
  });

  it('answers an unproven author once with the dashboard link and starts nothing', async () => {
    // (b)
    h.rally.serverSetAuthor = false;
    const svc = start();
    await turnOn(svc);
    h.rally.feed = [post('900', US100, { createdAt: h.now - 1000 })];
    await svc.tick();
    h.now += 60_000;
    await svc.tick();
    expect(h.launches).toEqual([]);
    expect(await h.store.activeRuns()).toEqual([]);
    expect(h.rally.posts.map(({ artifactRef, html }) => ({ artifactRef, html }))).toEqual([
      { artifactRef: US100.ref, html: rallyReplyText('identity_unproven', 'US100', url('US100')) },
    ]);
    expect(h.rally.posts[0]!.html).toContain(`<a href="${url('US100')}">Open US100 in Overdeck</a>`);
  });

  it('touches nothing without opt-in (control)', async () => {
    // (c)
    delegation = false;
    h.rally.feed = [post('900', US100, { createdAt: h.now - 1000 })];
    const svc = start();
    for (let i = 0; i < 3; i += 1) {
      await svc.tick();
      h.now += 60_000;
    }
    expect(h.rally.calls).toEqual([]);
    expect(h.launches).toEqual([]);
    expect(await h.store.activeRuns()).toEqual([]);
    await expect(h.store.cursor()).resolves.toBeNull();
    expect((await h.ledger.snapshot()).ledger.seen).toEqual({});
  });

  it('keeps a Slack request through the same ledger apart from Rally', async () => {
    // (e) The Slack contract fixture: a mention linking acme/web#42.
    const slackBody = {
      type: 'event_callback',
      team_id: 'T1',
      api_app_id: 'A1',
      event_id: 'Ev1',
      event_time: 1_700_000_000,
      event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: '1700000000.000100', text: '<@UAPP> please fix <https://github.com/acme/web/issues/42|acme/web#42>' },
    };
    const slack = decodeDelegation(
      { v: 2, eventId: '0f8fad5b-d9cb-469f-a165-70867728950e', provider: 'slack', installationId: 'T1', receivedAt: h.now, actorId: 'U1', body: JSON.stringify(slackBody) },
      { provider: 'slack', installationId: 'T1', capabilities: { start: true } },
    );
    const svc = start();
    await turnOn(svc);
    const effects = await h.ledger.apply(slack, h.now);
    expect(effects).toHaveLength(1);
    expect(effects[0]).toMatchObject({ kind: 'run', command: { provider: 'slack', action: 'start', subject: { tracker: 'github', ref: 'acme/web#42' } } });
    await svc.tick();
    expect(h.launches).toEqual([]);
    expect(await h.store.activeRuns()).toEqual([]);
    expect(h.rally.posts).toEqual([]);
    expect(Object.keys((await h.ledger.snapshot()).ledger.seen)).toEqual(['slack:T1:msg:C1:1700000000.000100']);
  });
});
