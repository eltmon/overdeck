/**
 * PAN-6509: the Rally delegation handler against a real `RallyDelegationStore` and a real
 * `IntegrationLedgerStore` on temp paths, a fake Rally port that records every call, and a fake
 * launcher whose `completion` each test settles by hand. No real process, network or projects.yaml
 * is touched.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RallyArtifact, RallyArtifactResolution, RallyPost } from '../../../../lib/tracker/rally-discussion.js';
import type { WorkAgentAction } from '../delegation-agents.js';
import {
  delegateRally,
  parseRallyCommand,
  rallyPipelineReady,
  rallyReplyText,
  type RallyDelegationDeps,
  type RallyPort,
  type RallyReplyCase,
  type ResolvedRallyProject,
} from '../factory-rally.js';
import { IntegrationLedgerStore } from '../integration-ledger.js';
import { RallyDelegationStore } from '../rally-delegations.js';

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
    port: rally,
    store,
    ledger,
    allowedUsers: async () => h.allowed,
    resolveProject: (id) => (h.projects.has(id) ? (h.projects.get(id) ?? null) : null),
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
      'started', 'resumed', 'attached', 'unsupported', 'not_allowed', 'identity_unproven', 'no_project',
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

describe('rallyPipelineReady (PAN-6509 D-9)', () => {
  it('is true for a dashed id and false for a Rally id until PAN-6605 lands', () => {
    expect(rallyPipelineReady('PAN-1')).toBe(true);
    expect(rallyPipelineReady('US100')).toBe(false);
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
    await delegateRally(request(US100, '970'), h.deps);
    h.launches[1]!.done.reject(new Error('exit 1'));
    h.launches[2]!.done.resolve();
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
