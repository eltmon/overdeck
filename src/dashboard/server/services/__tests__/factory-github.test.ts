/**
 * PAN-6507 WI-6, WI-7, WI-10: the GitHub intake against the real ledger and record store on
 * temporary paths, injected projects, and a fake launcher whose commands each test ends by hand.
 * No process, network or projects.yaml is touched.
 */
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decodeDelegation, type DerivedIssueState } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';
import { OPEN_GATE } from '../../../../../tests/helpers/passed.js';
import { usersHomeInUse } from '../../../../../tests/helpers/users-home.js';
import { currentGitHubEvent } from '../../../../lib/github-quota/event.js';
import type { GitHubRepoPermission } from '../../../../lib/github-issue-comments.js';
import type { PendingQuestion } from '../../../../lib/agent-enrichment.js';
import type { WorkAgentAction } from '../delegation-agents.js';
import { ChatReactions, markerOf } from '../chat-reactions.js';
import { delegateGitHub, endLostChecks, GitHubDelegationRuntime, gitHubReactionPort, githubStartInFlight, idle, type GitHubDelegationDeps, type GitHubDelivery, type GitHubReceipt } from '../factory-github.js';
import { GitHubDelegationStore, type GitHubDelegationRecord } from '../github-delegations.js';
import { startGitHubMirror, type GitHubMirror } from '../github-mirror-service.js';
import { IntegrationLedgerStore } from '../integration-ledger.js';

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const KEY = '9001:acme/web#42';
const ISSUE_URL = 'https://github.com/acme/web/issues/42';
const ALICE = { id: 501, login: 'alice', type: 'User' };
const MALLORY = { id: 666, login: 'mallory', type: 'User' };
const APP_ID = '77';

interface Launch {
  readonly args: readonly string[];
  readonly cwd: string;
  exit(code: number, waitForIdle?: boolean): Promise<void>;
}

type Body = Record<string, unknown>;

function issueBody(action: string, top: Body = {}, issue: Body = {}): Body {
  return {
    action,
    installation: { id: 9001 },
    repository: { full_name: 'acme/web', private: false },
    sender: ALICE,
    issue: {
      id: 7001,
      number: 42,
      state: 'open',
      html_url: ISSUE_URL,
      updated_at: '2026-12-15T12:00:00Z',
      user: ALICE,
      body: 'The store loses data.',
      ...issue,
    },
    ...top,
  };
}

let commentId = 8000;
function mention(text = '@overdeck-agent please do this', sender: Body = ALICE, top: Body = {}, issue: Body = {}): Body {
  commentId += 1;
  const comment = { id: commentId, user: sender, body: text, created_at: '2026-12-15T12:00:00Z' };
  return issueBody('created', { sender, comment, ...top }, issue);
}

const assignment = (top: Body = {}): Body => issueBody('assigned', { assignee: { login: 'acme-overdeck' }, ...top });

function delivery(body: Body, verified = true): GitHubDelivery {
  return {
    event: 'comment' in body ? 'issue_comment' : 'issues',
    body: JSON.stringify(body),
    payload: body as GitHubDelivery['payload'],
    verified,
  };
}

/** One machine: what GitHub, the projects and the agents answer, and everything that happened. */
class World {
  repositories = ['acme/web'];
  repos = [{ owner: 'acme', repo: 'web', prefix: 'WEB' }];
  tracker = 'github';
  jira = false;
  missingHome: string | null = null;
  permissions: Record<string, GitHubRepoPermission> = { alice: 'write' };
  permissionFails = false;
  covering: string | null = '9001';
  agentAction: WorkAgentAction = 'start';
  questions: PendingQuestion[] = [];
  readonly answer = vi.fn<GitHubDelegationDeps['answerQuestion']>(async () => ({ body: {} }));
  readonly message = vi.fn<GitHubDelegationDeps['messageAgent']>(async () => ({ delivered: true, queuedToMail: false }));
  readonly launches: Launch[] = [];
  onLaunch?: (args: readonly string[]) => void;
  readonly githubCalls: string[] = [];
  /** When each permission lookup was made. */
  readonly permissionCalls: number[] = [];
  readonly refreshed: string[] = [];
  readonly lines: string[] = [];
  /** What the reactions were told (PAN-8485). */
  readonly marks: unknown[][] = [];
  gate: GitHubDelegationDeps['gate'] = OPEN_GATE;
  runtime = new GitHubDelegationRuntime();
  ledger: IntegrationLedgerStore;
  store: GitHubDelegationStore;
  private ids = 0;

  constructor(readonly home: string) {
    this.ledger = new IntegrationLedgerStore(() => join(home, 'ledger.json'));
    this.store = new GitHubDelegationStore(() => join(home, 'delegations.json'));
  }

  /** A dashboard restart: new process memory over the same files. */
  restart(): void {
    this.ledger = new IntegrationLedgerStore(() => join(this.home, 'ledger.json'));
    this.store = new GitHubDelegationStore(() => join(this.home, 'delegations.json'));
    this.runtime = new GitHubDelegationRuntime();
  }

  deps(): GitHubDelegationDeps {
    return {
      config: async () => ({ repositories: this.repositories, assignee: 'acme-overdeck' }),
      botLogin: async () => 'overdeck-agent[bot]',
      appId: () => APP_ID,
      installationOf: async () => {
        this.githubCalls.push('installation');
        return this.covering;
      },
      permissionOf: async (_owner, _repo, login) => {
        this.githubCalls.push('permission');
        this.permissionCalls.push(Date.now());
        if (this.permissionFails) throw new Error('GitHub access lookup failed: 502');
        return this.permissions[login] ?? 'none';
      },
      gate: this.gate,
      reactions: {
        seen: (target) => { this.marks.push(['seen', target]); },
        startsWhen: (target, sign) => { this.marks.push(['sign', target, sign]); },
        startFailed: (target) => { this.marks.push(['failed', target]); },
      },
      owner: async () => ({ id: null, name: null }),
      readComment: async () => null,
      readIssue: async () => null,
      ledger: () => this.ledger,
      store: () => this.store,
      projects: {
        repos: () => this.repos,
        trackerOf: () => this.tracker,
        repoOf: (issueId) => ({ owner: 'acme', repo: 'web', number: Number(issueId.split('-')[1]) }),
        projectOf: () => ({ projectKey: 'web', projectPath: '/projects/web' }),
        missingHome: () => this.missingHome,
        hasJiraProject: () => this.jira,
      },
      workAgentAction: async () => this.agentAction,
      runningAgent: async () => 'agent-web-42',
      pendingQuestions: async () => this.questions,
      answerQuestion: this.answer,
      messageAgent: this.message,
      launch: async (args, { cwd }) => {
        let exit!: (code: number, waitForIdle?: boolean) => Promise<void>;
        const completion = new Promise<void>((resolve, reject) => {
          exit = async (code, waitForIdle = true) => {
            if (code === 0) resolve();
            else reject(new Error(`exit ${code}`));
            if (waitForIdle) await idle(this.runtime);
          };
        });
        this.launches.push({ args, cwd, exit });
        this.onLaunch?.(args);
        return { completion };
      },
      refresh: (key) => this.refreshed.push(key),
      now: () => NOW,
      newId: () => `00000000-0000-4000-8000-${String((this.ids += 1)).padStart(12, '0')}`,
      log: (line) => this.lines.push(line),
      runtime: this.runtime,
    };
  }

  deliver(body: Body, verified = true): Promise<GitHubReceipt> {
    return delegateGitHub(delivery(body, verified), this.deps());
  }

  commands(): (readonly string[])[] {
    return this.launches.map((launch) => launch.args);
  }

  record(): Promise<GitHubDelegationRecord | null> {
    return this.store.get(KEY);
  }
}

let home: string;
let world: World;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'factory-github-'));
  world = new World(home);
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(home, { recursive: true, force: true });
});

/** Nothing ran, nothing was written and GitHub was not asked. */
async function expectUntouched(): Promise<void> {
  expect(world.githubCalls).toEqual([]);
  expect(world.launches).toEqual([]);
  expect(world.refreshed).toEqual([]);
  expect(await readdir(home)).toEqual([]);
}

describe('delegateGitHub intake', () => {
  it('ignores an unsigned delivery and a repository that is not enabled before any call or write', async () => {
    await expect(world.deliver(mention(), false)).resolves.toEqual({ kind: 'ignored', reason: 'unverified' });
    world.repositories = [];
    await expect(world.deliver(mention())).resolves.toEqual({ kind: 'ignored', reason: 'not_enabled' });
    await expectUntouched();
  });

  it('ignores an edit, a comment without a mention, the App’s own comment and a delivery without an installation', async () => {
    const own = mention();
    own['comment'] = { ...(own['comment'] as Body), performed_via_github_app: { id: Number(APP_ID) } };
    await expect(world.deliver(own)).resolves.toEqual({ kind: 'ignored', reason: 'echo' });
    await expect(world.deliver({ ...mention(), action: 'edited' })).resolves.toEqual({ kind: 'ignored', reason: 'not_addressed' });
    await expect(world.deliver(mention('thanks'))).resolves.toEqual({ kind: 'ignored', reason: 'not_addressed' });
    await expect(world.deliver(mention(undefined, ALICE, { installation: undefined }))).resolves.toEqual({ kind: 'ignored', reason: 'no_installation' });
    await expectUntouched();
  });

  it('asks for a request as work of its ticket, and opens none for an ordinary comment (PAN-7796)', async () => {
    const asked: Array<string | undefined> = [];
    const note = (what: string) => { const event = currentGitHubEvent(); asked.push(event ? `${what} for ${event.kind} ${event.subject}` : `${what} as a look`); };
    const deps = world.deps();
    const noted: GitHubDelegationDeps = {
      ...deps,
      botLogin: async () => { note('name of the App'); return deps.botLogin(); },
      installationOf: async (owner, repo) => { note('installation'); return deps.installationOf(owner, repo); },
      permissionOf: async (owner, repo, login) => { note('permission'); return deps.permissionOf(owner, repo, login); },
    };
    await delegateGitHub(delivery(mention('thanks')), noted);
    expect(asked).toEqual(['name of the App as a look']);
    asked.length = 0;
    await expect(delegateGitHub(delivery(mention()), noted)).resolves.toMatchObject({ outcome: 'started' });
    expect(asked).toEqual(['name of the App as a look', 'installation for issue-write acme/web#42', 'permission for issue-write acme/web#42']);
  });

  it('starts the issue from a mention and records the run', async () => {
    await expect(world.deliver(mention())).resolves.toEqual({ kind: 'done', outcome: 'started', issueUrl: ISSUE_URL });
    expect(world.commands()).toEqual([['start', 'WEB-42', '--plan', 'auto']]);
    expect(world.launches[0]!.cwd).toBe('/projects/web');
    expect(await world.record()).toMatchObject({
      issueId: 'WEB-42',
      projectKey: 'web',
      state: 'started',
      note: 'starting',
      requestedBy: 'alice',
      statusDirty: true,
    });
    expect(world.refreshed).toEqual([KEY]);
  });

  it('starts once when an assignment and a mention arrive together', async () => {
    const receipts = await Promise.all([world.deliver(assignment()), world.deliver(mention())]);
    expect(world.commands()).toEqual([['start', 'WEB-42', '--plan', 'auto']]);
    expect(receipts.map((receipt) => ('outcome' in receipt ? receipt.outcome : receipt.kind)).sort()).toEqual(['attached', 'started']);
    expect(await world.record()).toMatchObject({ state: 'started', note: 'already_running' });
  });

  it('resumes a stopped agent, and joins one that runs without launching anything', async () => {
    world.agentAction = 'resume';
    await world.deliver(mention());
    expect(world.commands()).toEqual([['resume', 'WEB-42']]);
    const first = await world.record();
    await world.launches[0]!.exit(0);
    world.agentAction = 'running';
    await expect(world.deliver(mention())).resolves.toMatchObject({ kind: 'done', outcome: 'attached' });
    expect(world.launches).toHaveLength(1);
    expect((await world.record())!.runId).toBe(first!.runId);
  });

  it('denies a sender without write access silently', async () => {
    world.permissions = { alice: 'write', mallory: 'read' };
    await expect(world.deliver(mention(undefined, MALLORY))).resolves.toEqual({ kind: 'denied', reason: 'actor_not_allowed' });
    const { ledger } = await world.ledger.snapshot();
    expect(ledger.audit).toMatchObject([{ outcome: 'rejected', code: 'actor_not_allowed' }]);
    expect(ledger.seen).toEqual({});
    expect(world.launches).toEqual([]);
    expect(world.refreshed).toEqual([]);
    expect(await world.record()).toBeNull();
  });

  it('denies an installation that does not cover the repository, and a sender who did not write the comment', async () => {
    world.covering = '9002';
    await expect(world.deliver(mention())).resolves.toEqual({ kind: 'denied', reason: 'cross_install' });
    const spoofed = mention();
    spoofed['sender'] = MALLORY;
    await expect(world.deliver(spoofed)).resolves.toEqual({ kind: 'denied', reason: 'spoofed_actor' });
    expect((await world.ledger.snapshot()).ledger.audit.map((entry) => entry.code)).toEqual(['cross_install', 'spoofed_actor']);
    expect(world.launches).toEqual([]);
  });

  describe('a request whose sender GitHub does not answer about (PAN-7796)', () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
    const tries = (count: number) => eventually(() => expect(world.permissionCalls.length).toBeGreaterThanOrEqual(count), { intervalMs: 1_000, pauseMs: 2 });
    const checks = () => world.store.openChecks();

    it('asks for five minutes, then runs and claims nothing and says so on the ticket', async () => {
      world.permissionFails = true;
      const body = mention();
      const receipt = world.deliver(body);
      await tries(9);
      await expect(receipt).resolves.toEqual({ kind: 'unavailable', reason: 'access_unproven', issueUrl: ISSUE_URL });
      const [first = 0] = world.permissionCalls;
      expect(world.permissionCalls.map((at) => Math.round((at - first) / 1_000))).toEqual([0, 2, 7, 22, 52, 112, 172, 232, 292]);
      expect(world.launches).toEqual([]);
      const { ledger, requests } = await world.ledger.snapshot();
      expect(ledger.seen).toEqual({});
      expect(requests).toMatchObject([{ provider: 'github', action: 'start', disposition: 'run', actorId: '501' }]);
      expect(await world.record()).toMatchObject({ issueId: 'WEB-42', state: 'refused', note: 'access_unproven', requestedBy: 'alice' });
      expect(world.refreshed).toEqual([KEY]);
      expect(await checks()).toEqual([]);

      // GitHub's Redeliver sends the same event again once access can be read.
      world.permissionFails = false;
      await expect(world.deliver(body)).resolves.toMatchObject({ kind: 'done', outcome: 'started' });
    });

    it('runs it once when the answer comes, and every try is work of the ticket', async () => {
      const deps = world.deps();
      const asked: Array<string | undefined> = [];
      const answers = [() => { throw new Error('502'); }, () => { throw new Error('fetch failed'); }, () => 'write' as const];
      const receipt = delegateGitHub(delivery(mention()), {
        ...deps,
        permissionOf: async () => {
          const event = currentGitHubEvent();
          asked.push(event ? `${event.kind} ${event.subject}` : 'a look');
          return answers[asked.length - 1]!();
        },
      });
      await eventually(() => expect(asked).toHaveLength(3), { intervalMs: 1_000 });
      await expect(receipt).resolves.toMatchObject({ kind: 'done', outcome: 'started' });
      expect(asked).toEqual(Array(3).fill('issue-write acme/web#42'));
      expect(world.launches).toHaveLength(1);
      expect(await checks()).toEqual([]);
      expect((await world.record())?.note).not.toBe('access_unproven');
    });

    it('leaves no line when the answer is no', async () => {
      world.permissionFails = true;
      const receipt = world.deliver(mention(undefined, MALLORY));
      await tries(2);
      expect(await checks()).toMatchObject([{ number: 42, login: 'mallory' }]);
      world.permissionFails = false;
      await tries(3);
      await expect(receipt).resolves.toEqual({ kind: 'denied', reason: 'actor_not_allowed' });
      expect(world.launches).toEqual([]);
      expect(world.refreshed).toEqual([]);
      expect(await world.record()).toBeNull();
      expect(await checks()).toEqual([]);
    });

    it('asks again when the installation or the name of the App gave no answer', async () => {
      const deps = world.deps();
      let names = 0;
      let installations = 0;
      const receipt = delegateGitHub(delivery(mention()), {
        ...deps,
        botLogin: async () => { if ((names += 1) < 3) throw new Error('502'); return deps.botLogin(); },
        installationOf: async (owner, repo) => { if ((installations += 1) < 3) throw new Error('502'); return deps.installationOf(owner, repo); },
      });
      await tries(1);
      await expect(receipt).resolves.toMatchObject({ kind: 'done', outcome: 'started' });
      expect([names, installations]).toEqual([3, 3]);
    });

    it('runs a stop after the start that waited, and both within the time of their own arrival', async () => {
      world.permissionFails = true;
      const started = world.deliver(mention());
      await tries(2);
      const stopped = world.deliver(mention('@overdeck-agent stop'));
      await eventually(async () => expect(await checks()).toHaveLength(2), { intervalMs: 1 });
      expect(world.launches).toEqual([]);
      world.permissionFails = false;
      await tries(4);
      await expect(started).resolves.toMatchObject({ outcome: 'started' });
      await expect(stopped).resolves.toMatchObject({ outcome: 'stopping' });
      await world.launches[0]!.exit(0, false);
      await eventually(() => expect(world.commands()).toEqual([['start', 'WEB-42', '--plan', 'auto'], ['kill', 'WEB-42']]));
      await world.launches[1]!.exit(0);
      expect(await world.record()).toMatchObject({ state: 'stopped' });
    });

    it('says so on the ticket when the dashboard restarts meanwhile', async () => {
      world.permissionFails = true;
      void world.deliver(mention());
      await tries(1);
      await eventually(async () => expect(await checks()).toHaveLength(1), { intervalMs: 1 });
      world.restart();
      await endLostChecks(world.store, world.deps());
      expect(await world.record()).toMatchObject({ issueId: 'WEB-42', state: 'refused', note: 'access_unproven', requestedBy: 'alice', statusDirty: true });
      expect(await checks()).toEqual([]);
      expect(world.launches).toEqual([]);
    });
  });

  it.each([
    ['repo_mismatch', () => void (world.repos = [...world.repos, { owner: 'Acme', repo: 'Web', prefix: 'SITE' }])],
    ['tracker_mismatch', () => void (world.tracker = 'jira')],
    ['tracker_mismatch', () => void ((world.repos = []), (world.jira = true))],
    ['no_project', () => void (world.repos = [])],
  ] as const)('refuses with %s when the repository does not map to one GitHub-tracked project', async (note, arrange) => {
    arrange();
    await expect(world.deliver(mention())).resolves.toEqual({ kind: 'failed', outcome: note, issueUrl: ISSUE_URL });
    expect(await world.record()).toMatchObject({ state: 'refused', note, issueId: null });
    expect(world.launches).toEqual([]);
  });

  it('answers a request for a ticket without a home with the projects to choose from, and starts nothing (PAN-7807)', async () => {
    world.missingHome = 'WEB-42 has no home project. The prefix WEB is shared by web and site.';
    await expect(world.deliver(mention())).resolves.toEqual({ kind: 'failed', outcome: 'no_home', issueUrl: ISSUE_URL });
    expect(await world.record()).toMatchObject({ state: 'refused', note: 'no_home', issueId: 'WEB-42', projectKey: null });
    expect(world.launches).toEqual([]);

    const bodies: string[] = [];
    const mirror = startGitHubMirror({
      store: world.store, dashboardUrl: 'https://overdeck.localhost', repositories: async () => ['acme/web'], botLogin: async () => 'overdeck-agent[bot]',
      find: async () => null, create: async (_owner, _repo, _number, body) => { bodies.push(body); return 1; }, edit: async () => {},
      derivedState: () => null, runningAgent: async () => null, pendingQuestions: async () => [], missingHome: () => world.missingHome, log: () => {},
    });
    try {
      await mirror.reconcileNow(KEY);
    } finally {
      mirror.stop();
    }
    expect(bodies).toEqual([expect.stringContaining('The prefix WEB is shared by web and site.')]);
  });

  it('refuses a closed issue and an agent that cannot start', async () => {
    await expect(world.deliver(mention(undefined, ALICE, {}, { state: 'closed' }))).resolves.toMatchObject({ kind: 'failed', outcome: 'issue_closed' });
    expect(await world.record()).toMatchObject({ state: 'refused', note: 'issue_closed', issueId: 'WEB-42' });
    world.agentAction = 'blocked';
    await expect(world.deliver(mention())).resolves.toMatchObject({ kind: 'failed', outcome: 'agent_blocked' });
    expect(await world.record()).toMatchObject({ state: 'refused', note: 'agent_blocked' });
    expect(world.launches).toEqual([]);
  });

  it('marks the run failed when the start command fails, and opens a new run for the next mention', async () => {
    await world.deliver(mention());
    const failed = await world.record();
    await world.launches[0]!.exit(1);
    expect(await world.record()).toMatchObject({ runId: failed!.runId, state: 'failed', note: 'start_failed', statusDirty: true });
    expect(world.refreshed).toEqual([KEY, KEY]);
    await world.deliver(mention());
    const next = await world.record();
    expect(next).toMatchObject({ state: 'started', note: 'starting', statusCommentId: null });
    expect(next!.runId).not.toBe(failed!.runId);
  });

  it('frees the event when the agent state cannot be read, so a redelivery runs it', async () => {
    const body = mention();
    const broken = { ...world.deps(), workAgentAction: () => Promise.reject(new Error('unreadable')) };
    await expect(delegateGitHub(delivery(body), broken)).resolves.toMatchObject({ kind: 'unavailable', reason: 'local_failure' });
    await expect(world.deliver(body)).resolves.toMatchObject({ kind: 'done', outcome: 'started' });
  });

  it('is unavailable on a dashboard that is not the primary, and ignores a delivery without an App', async () => {
    const reason = async (overrides: Partial<GitHubDelegationDeps>) => {
      const receipt = await delegateGitHub(delivery(mention()), { ...world.deps(), ...overrides });
      return 'reason' in receipt ? `${receipt.kind} ${receipt.reason}` : receipt.kind;
    };
    await expect(reason({ ledger: () => null })).resolves.toBe('unavailable not_primary');
    await expect(reason({ botLogin: async () => null })).resolves.toBe('ignored no_app');
    expect(world.launches).toEqual([]);
  });

  it('logs ids and outcomes only', async () => {
    await world.deliver(mention('@overdeck-agent the secret plan'));
    world.permissions = {};
    await world.deliver(mention('@overdeck-agent the secret plan', MALLORY));
    expect(world.lines).toEqual([
      '[github-agent] 00000000-0000-4000-8000-000000000001 done started',
      '[github-agent] 00000000-0000-4000-8000-000000000003 denied actor_not_allowed',
    ]);
  });
});

describe('githubStartInFlight (PAN-7729)', () => {
  it('is true while the launched start runs and false after it exits', async () => {
    expect(githubStartInFlight('WEB-42', world.runtime)).toBe(false);
    await world.deliver(mention());
    expect(githubStartInFlight('WEB-42', world.runtime)).toBe(true);
    await world.launches[0]!.exit(0);
    expect(githubStartInFlight('WEB-42', world.runtime)).toBe(false);
  });
});

describe('GitHub replies and stop', () => {
  async function posted(toolId = 'q1', count = 1, postedAt = NOW - 1000) {
    world.agentAction = 'running';
    await world.deliver(assignment());
    const options = ['Postgres', 'SQLite'].map((label) => ({ label, description: '' }));
    const question = { header: 'Database', question: 'Which database?', options, multiSelect: false };
    world.questions = [{ toolId, timestamp: new Date(NOW).toISOString(), questions: Array(count).fill(question) }];
    await world.store.update(KEY, (r) => ({ ...r!, question: { toolId, postedAt }, postedKeys: ['q:' + toolId] }), NOW);
  }

  it('answers a posted question by number once even across redelivery', async () => {
    await posted();
    const reply = mention('@overdeck-agent 2');
    await world.deliver(reply);
    await world.deliver(reply);
    await idle(world.runtime);
    expect(world.answer).toHaveBeenCalledExactlyOnceWith('agent-web-42', { answers: ['SQLite'], toolUseId: 'q1' });
    expect(world.message).not.toHaveBeenCalled();
    expect(await world.record()).toMatchObject({ note: 'answer_sent', question: null });
  });

  it.each([
    ['operator-decision:1', 1, NOW], ['deft-escalation:1', 1, NOW], ['deft-menu:1', 1, NOW],
    ['q1', 2, NOW], ['q1', 1, NOW + 1], ['replaced', 1, NOW],
  ] as const)('sends one keyed message for %s (count %i, posted %i)', async (toolId, count, at) => {
    await posted(toolId, count, at);
    if (toolId === 'replaced') world.questions[0]!.toolId = 'other';
    await world.deliver(mention('@overdeck-agent stop using Redis'));
    await idle(world.runtime);
    expect(world.answer).not.toHaveBeenCalled();
    expect(world.message).toHaveBeenCalledExactlyOnceWith('agent-web-42',
      expect.stringMatching(/OVERDECK_TRACKER_TEXT.*source=github kind=comment.*\nstop using Redis\n<<<END_OVERDECK_TRACKER_TEXT/),
      'github-reply', { dedupKey: 'github:comment:' + commentId });
  });

  it.each([[404, '', 1], [409, 'decision-closed', 1], [409, 'owned-by-other', 0], [409, 'decision-busy', 0]] as const)(
    'falls back only for stale answers (%i %s)', async (status, code, calls) => {
      await posted();
      world.answer.mockResolvedValue({ status, body: { code } });
      await world.deliver(mention());
      await idle(world.runtime);
      expect(world.message).toHaveBeenCalledTimes(calls);
      expect((await world.record())?.note).toBe(calls ? 'message_sent' : 'message_failed');
    },
  );

  it.each(['start', 'resume'] as const)('delivers overlapping mentions once in order only after %s succeeds', async (action) => {
    world.agentAction = action;
    let ready = false;
    const deps = { ...world.deps(), runningAgent: vi.fn(async () => ready ? 'agent-web-42' : null) };
    const first = delivery(mention('@overdeck-agent first request'));
    const firstId = commentId;
    const second = delivery(mention('@overdeck-agent second request'));
    const secondId = commentId;
    await expect(delegateGitHub(first, deps)).resolves.toMatchObject({ outcome: action === 'start' ? 'started' : 'resumed' });
    await expect(delegateGitHub(second, deps)).resolves.toMatchObject({ outcome: 'attached' });
    await expect(delegateGitHub(second, deps)).resolves.toEqual({ kind: 'duplicate' });
    expect(world.launches).toHaveLength(1);
    expect(deps.runningAgent).not.toHaveBeenCalled();
    expect(world.message).not.toHaveBeenCalled();

    ready = true;
    await world.launches[0]!.exit(0);
    expect(world.message).toHaveBeenCalledTimes(2);
    expect(world.message).toHaveBeenNthCalledWith(1, 'agent-web-42', expect.stringContaining('\nfirst request\n'),
      'github-reply', { dedupKey: 'github:comment:' + firstId });
    expect(world.message).toHaveBeenNthCalledWith(2, 'agent-web-42', expect.stringContaining('\nsecond request\n'),
      'github-reply', { dedupKey: 'github:comment:' + secondId });
  });

  it.each(['start', 'resume'] as const)('drops all queued mentions when %s fails', async (action) => {
    world.agentAction = action;
    await world.deliver(mention());
    await world.deliver(mention('@overdeck-agent second request'));
    await world.launches[0]!.exit(1);
    expect(world.message).not.toHaveBeenCalled();
    expect(await world.record()).toMatchObject({ state: 'failed', note: 'start_failed' });
  });

  it.each(['second page', 'read error'])('delivers the trigger even when planner context omits it (%s)', async (scenario) => {
    const text = 'implement SQLite only, do not add Redis';
    const trigger = { id: 51, body: '@overdeck-agent ' + text, user: ALICE, created_at: '2026-12-15T12:00:00Z' };
    const comments = [...Array(50).fill({ body: 'Earlier discussion' }), trigger];
    const readComments = async () => {
      if (scenario === 'read error') throw new Error('comment context unavailable');
      return comments.slice(0, 50);
    };
    // Simulate the planner's first page and its empty-context fallback during launch.
    const deps = world.deps();
    const context: string[] = [];
    const launch: GitHubDelegationDeps['launch'] = async (args, input) => {
      const page = await readComments().catch(() => []);
      context.push(...page.map((comment) => comment.body));
      return deps.launch(args, input);
    };
    const request = delivery(issueBody('created', { comment: trigger }));
    const planner = { ...deps, launch, runningAgent: async () => 'planning-web-42' };
    await delegateGitHub(request, planner);
    expect(world.commands()).toEqual([['start', 'WEB-42', '--plan', 'auto']]);
    expect(context).toHaveLength(scenario === 'read error' ? 0 : 50);
    expect(context).not.toContain(trigger.body);
    expect(world.message).not.toHaveBeenCalled();
    await world.launches[0]!.exit(0);
    await expect(delegateGitHub(request, planner)).resolves.toEqual({ kind: 'duplicate' });
    expect(world.message).toHaveBeenCalledExactlyOnceWith('planning-web-42',
      expect.stringMatching(/OVERDECK_TRACKER_TEXT.*source=github kind=comment.*\nimplement SQLite only, do not add Redis\n<<<END_OVERDECK_TRACKER_TEXT/),
      'github-reply', { dedupKey: 'github:comment:51' });
    expect(JSON.stringify([await world.record(), await world.ledger.snapshot(), world.lines])).not.toContain(text);
  });

  it.each([0, 1])('waits for start to exit before killing the run (kill exit %i)', async (code) => {
    await world.deliver(mention());
    await world.deliver(mention('@overdeck-agent second request'));
    await world.deliver(mention('@overdeck-agent Stop!'));
    expect(world.launches).toHaveLength(1);
    const nextLaunch = new Promise<readonly string[]>((resolve) => { world.onLaunch = resolve; });
    await world.launches[0]!.exit(0, false);
    expect(await nextLaunch).toEqual(['kill', 'WEB-42']);
    await world.launches[1]!.exit(code);
    expect(world.message).not.toHaveBeenCalled();
    expect(await world.record()).toMatchObject(code ? { state: 'started', note: 'stop_failed' } : { state: 'stopped', note: 'stopped' });
  });

  it('leaves an unrelated agent alone', async () => {
    world.agentAction = 'running';
    await world.deliver(mention('@overdeck-agent stop'));
    expect(world.launches).toHaveLength(0);
    expect((await world.record())?.note).toBe('nothing_to_stop');
  });

  it.each([0, 1])('only delivers after a successful resume (exit %i)', async (code) => {
    world.agentAction = 'resume';
    await world.deliver(mention());
    expect(world.commands()).toEqual([['resume', 'WEB-42']]);
    expect(world.message).not.toHaveBeenCalled();
    await world.launches[0]!.exit(code);
    expect(world.message).toHaveBeenCalledTimes(code ? 0 : 1);
  });
});

describe('the reactions on a request (PAN-8485)', () => {
  const on = (eventId: string) => ({ provider: 'github', installationId: '9001', place: 'acme/web', eventId });
  const onComment = () => on(`comment:${commentId}`);
  const AGENT = { kind: 'agent', issueId: 'WEB-42' };

  it('marks a comment and stores the agent that is launched, and forgets it when the command fails', async () => {
    await world.deliver(mention());
    expect(world.marks).toEqual([['seen', onComment()], ['sign', onComment(), AGENT]]);
    await world.launches[0]!.exit(1);
    expect(world.marks.slice(2)).toEqual([['failed', onComment()]]);
    expect(world.message).not.toHaveBeenCalled();
  });

  it('marks the issue for an assignment, also when the agent runs already', async () => {
    world.agentAction = 'running';
    await world.deliver(assignment());
    expect(world.marks).toEqual([['seen', on('issue:42')], ['sign', on('issue:42'), AGENT]]);
  });

  it('marks what waits for the owner, and nothing that is refused, denied or sent again', async () => {
    world.gate = { admit: async () => ({ waits: 'entry-1' }) };
    await world.deliver(mention());
    expect(world.marks).toEqual([['seen', onComment()]]);
    world.marks.length = 0;
    world.gate = { admit: async () => ({ refused: 'list_full' }) };
    await world.deliver(mention());
    await world.deliver(mention(undefined, MALLORY));
    world.gate = OPEN_GATE;
    const body = mention();
    await world.deliver(body);
    const before = world.marks.length;
    await expect(world.deliver(body)).resolves.toEqual({ kind: 'duplicate' });
    expect(before).toBe(2);
    expect(world.marks).toHaveLength(before);
  });

  it.each([
    ['sent', { delivered: true, queuedToMail: false }, 1], ['saved as mail', { delivered: false, queuedToMail: true }, 0], ['not delivered', { delivered: false, queuedToMail: false }, 0],
  ] as const)('looks for the envelope of a comment for a running agent that was %s', async (_how, outcome, signs) => {
    world.agentAction = 'running';
    world.message.mockResolvedValue(outcome);
    await world.deliver(mention('@overdeck-agent use SQLite'));
    await idle(world.runtime);
    const marker = markerOf(world.message.mock.calls[0]![1]);
    expect(marker).toMatch(/^[0-9a-f]{16}$/);
    expect(world.marks.slice(1)).toEqual(signs === 0 ? [] : [['sign', onComment(), { kind: 'message', to: 'agent', name: 'agent-web-42', marker }]]);
  });

  it('marks a stop, which starts nothing', async () => {
    await world.deliver(mention('@overdeck-agent stop'));
    expect(world.marks).toEqual([['seen', onComment()]]);
  });

  it('asks GitHub as work of the repository, for an issue, a comment and a review comment', async () => {
    const asked: unknown[] = [];
    const port = gitHubReactionPort(async (...args) => { asked.push([...args, currentGitHubEvent()?.kind]); });
    await port.react(on('issue:42'), 'seen');
    await port.react(on('comment:8001'), 'started');
    await port.react(on('review-comment:8002'), 'seen');
    expect(asked).toEqual([
      ['acme', 'web', { kind: 'issue', id: 42 }, 'eyes', 'issue-write'],
      ['acme', 'web', { kind: 'comment', id: 8001 }, '+1', 'issue-write'],
      ['acme', 'web', { kind: 'review-comment', id: 8002 }, 'eyes', 'issue-write'],
    ]);
  });

  it('starts the agent and says nothing on the issue when GitHub refuses the reaction', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const reactions = new ChatReactions({ path: () => join(home, 'reactions.json') });
    const react = vi.fn(async () => { throw new Error('GitHub reaction failed: 403'); });
    reactions.register('github', gitHubReactionPort(react));
    await expect(delegateGitHub(delivery(mention()), { ...world.deps(), reactions })).resolves.toMatchObject({ outcome: 'started' });
    await reactions.idle();
    expect(react).toHaveBeenCalledOnce();
    expect(warn.mock.calls).toEqual([[`[chat-reactions] github comment:${commentId} seen failed`]]);
    warn.mockRestore();
    expect(world.commands()).toEqual([['start', 'WEB-42', '--plan', 'auto']]);
    expect(await world.record()).toMatchObject({ state: 'started', note: 'starting' });
  });
});

describe('delegated GitHub issue', () => {
  let mirror: GitHubMirror;
  let state: DerivedIssueState['state'];
  let failAfterCreate: boolean;
  /** The setting of PAN-8481. */
  let showsQuestions: boolean;
  const comments = new Map<number, string>();
  const pr = { url: 'https://github.com/acme/web/pull/57', number: 57, reviewState: 'approved', checks: 'green', mergeable: true } as const;

  function connect() {
    mirror = startGitHubMirror({
      store: world.store, now: () => NOW, repositories: async () => world.repositories,
      botLogin: world.deps().botLogin, dashboardUrl: 'https://overdeck.localhost',
      runningAgent: world.deps().runningAgent, pendingQuestions: world.deps().pendingQuestions,
      showsQuestions: () => showsQuestions,
      startInFlight: (issueId) => githubStartInFlight(issueId, world.runtime), workStartNotice: () => null,
      derivedState: (issueId) => ({ issueId, state, ...(state === 'working' ? {} : { pr }) }),
      find: async (_owner, _repo, _number, marker) => {
        world.githubCalls.push('find');
        return [...comments].find(([, text]) => text.startsWith(marker))?.[0] ?? null;
      },
      create: async (owner, repo, number, text) => {
        world.githubCalls.push(`create:${owner}/${repo}#${number}`);
        const id = comments.size + 1;
        comments.set(id, text);
        if (failAfterCreate) {
          failAfterCreate = false;
          vi.spyOn(world.store, 'update').mockRejectedValueOnce(new Error('disk full'));
        }
        return id;
      },
      edit: async (_owner, _repo, id, text) => {
        world.githubCalls.push('edit');
        comments.set(id, text);
      },
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    state = 'working';
    failAfterCreate = false;
    showsQuestions = true;
    comments.clear();
    connect();
  });
  afterEach(() => {
    mirror.stop();
    vi.restoreAllMocks();
  });

  async function send(body: Body) {
    const receipt = await delegateGitHub(delivery(body), { ...world.deps(), refresh: (key) => void mirror.reconcileNow(key) });
    await idle(world.runtime);
    await mirror.reconcileNow();
    return receipt;
  }

  it('github applies the configured behavior', async () => {
    await send({ ...mention(), action: 'edited' });
    await send(mention(undefined, MALLORY));
    await send(mention(undefined, ALICE, { repository: { full_name: 'mallory/web' } }));
    await send(mention(undefined, ALICE, {}, { pull_request: {} }));
    expect(world.commands()).toEqual([]);
    expect(comments.size).toBe(0);

    world.repos.push({ owner: 'acme', repo: 'web', prefix: 'SITE' });
    await send(mention());
    expect(world.commands()).toEqual([]);
    expect(comments.size).toBe(1);
    expect(comments.get(1)).toContain('more than one Overdeck project');
    world.repos.pop();

    await world.deliver(assignment());
    await world.launches[0]!.exit(0);
    world.agentAction = 'running';
    await send(mention());
    expect(comments.get(2)).toContain('**Overdeck** is working on WEB-42: working.');
    state = 'in-review';
    await mirror.reconcileNow();
    expect(comments.get(2)).toContain('- Pull request: [#57](' + pr.url + ')');
    for (state of ['ready', 'merged'] as const) await mirror.reconcileNow();
    expect(world.commands()).toEqual([['start', 'WEB-42', '--plan', 'auto']]);
    expect(world.message).toHaveBeenCalledOnce();
    expect(comments.size).toBe(3);
    expect(comments.get(2)).toContain('WEB-42: merged.');
    expect(comments.get(3)).toContain('@alice WEB-42 is ready: [#57](' + pr.url + ') passed review and checks and is ready to merge.');
    expect(world.githubCalls.filter((op) => op === 'create:acme/web#42')).toHaveLength(3);
    expect((await world.record())?.state).toBe('finished');
  });

  it('posts the question on the issue and accepts a reply for that question', async () => {
    world.agentAction = 'running';
    const options = ['Postgres', 'SQLite'].map((label) => ({ label, description: '' }));
    world.questions = [{ toolId: 'q1', timestamp: '', questions: [
      { header: 'Database', question: 'Which database should the store use?', options, multiSelect: false },
    ] }];
    await send(assignment());
    expect(comments.get(1)).toContain('> Which database should the store use?\n\n1. Postgres\n2. SQLite');
    expect(comments.get(2)).toContain('Waiting for an answer');
    // PAN-8481: off is the default since then, and the question still stands there.
    showsQuestions = false;
    await send(mention('@overdeck-agent 2'));
    expect(world.answer).toHaveBeenCalledExactlyOnceWith('agent-web-42', { answers: ['SQLite'], toolUseId: 'q1' });
    expect(comments.size).toBe(2);
  });

  it('github preserves state on refusal or retry', async () => {
    const body = mention();
    world.repositories = [];
    await world.deliver(body);
    await expectUntouched();
    world.repositories = ['acme/web'];
    world.permissionFails = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const failed = send(body);
    await eventually(() => expect(world.permissionCalls).toHaveLength(9), { intervalMs: 1_000, pauseMs: 2 });
    await expect(failed).resolves.toMatchObject({ kind: 'unavailable', reason: 'access_unproven' });
    vi.useRealTimers();
    expect(comments.get(1)).toContain('Overdeck could not check alice’s access to this repository, so it did not act on this request.');
    expect(world.launches).toHaveLength(0);
    expect((await world.ledger.snapshot()).requests).toHaveLength(1);
    expect(comments.size).toBe(1);
    expect(comments.get(1)).toContain('https://overdeck.localhost/issues/WEB-42');

    world.permissionFails = false;
    failAfterCreate = true;
    await world.deliver(body);
    await world.launches[0]!.exit(0);
    await mirror.reconcileNow();
    expect((await world.record())?.statusCommentId).toBeNull();
    mirror.stop();
    world.restart();
    connect();
    await expect(send(body)).resolves.toEqual({ kind: 'duplicate' });
    expect((await world.record())?.statusCommentId).toBe(2);
    const before = await world.record();
    await send(mention(undefined, MALLORY));
    expect(await world.record()).toEqual(before);
    const { ledger } = await world.ledger.snapshot();
    expect(ledger.audit.filter((entry) => entry.code === 'actor_not_allowed')).toHaveLength(1);
    expect(world.launches).toHaveLength(1);
    expect(comments.size).toBe(2);

    const slack = decodeDelegation({
      v: 2, eventId: world.deps().newId(), provider: 'slack', installationId: 'T1', receivedAt: NOW, actorId: 'U1',
      body: JSON.stringify({ type: 'event_callback', team_id: 'T1', event_id: 'Ev1',
        event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: '1700000000.000100', text: '<https://linear.app/acme/issue/ENG-7>' } }),
    }, { provider: 'slack', installationId: 'T1' });
    expect(slack).toMatchObject({ ok: true, command: { provider: 'slack', subject: { tracker: 'linear' } } });
    await world.ledger.apply(slack, NOW);
    expect(Object.keys((await world.ledger.snapshot()).ledger.seen)).toContain('slack:T1:msg:C1:1700000000.000100');
    await mirror.reconcileNow();
    expect(comments.size).toBe(2);
  });
});

it('leaves an assignment and a comment on an issue of another dashboard to that dashboard (PAN-7850)', async () => {
  const restore = usersHomeInUse();
  try {
    await expect(world.deliver(assignment())).resolves.toEqual({ kind: 'ignored', reason: 'elsewhere' });
    await expect(world.deliver(mention())).resolves.toEqual({ kind: 'ignored', reason: 'elsewhere' });
    expect(world.message).not.toHaveBeenCalled();
    await expectUntouched();
  } finally {
    restore();
  }
});
