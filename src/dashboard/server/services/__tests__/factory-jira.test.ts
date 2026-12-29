/**
 * PAN-6508 WI-6, WI-7: the Jira intake against the real ledger and record store on temporary
 * paths, real JiraTrackers whose fetch is faked per site, and a fake launcher whose commands each
 * test ends by hand. No process, network or projects.yaml is touched.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decodeDelegation } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';
import { OPEN_GATE } from '../../../../../tests/helpers/passed.js';
import { seedSharedPrefix } from '../../../../../tests/helpers/shared-prefix.js';
import { usersHomeInUse } from '../../../../../tests/helpers/users-home.js';
import type { PendingQuestion } from '../../../../lib/agent-enrichment.js';
import { currentGitHubEvent } from '../../../../lib/github-quota/event.js';
import { resetDataModeForTests, setDataModeState } from '../../../../lib/network/data-mode.js';
import { JiraTracker } from '../../../../lib/tracker/jira.js';
import { jiraAutomationRules } from '../../../../lib/triggers/setup.js';
import { _resetTriggerRateLimitsForTests, deliverTriggerEvent } from '../../../../lib/triggers/deliver.js';
import { REPLAY_SCOPES, SignedReplayGuard } from '../../../../lib/signed-delivery-replay.js';
import { hashUrlSecret, type JiraTriggerTarget, type TriggerRecord } from '../../../../lib/triggers/store.js';
import type { WorkAgentAction } from '../delegation-agents.js';
import {
  currentJiraDelegation,
  delegateJira,
  deliverJira,
  JiraDelegationRuntime,
  jiraDelegationDeps,
  parseJiraDelivery,
  startJiraDelegation,
  stopJiraDelegation,
  type JiraDelegationDeps,
  type JiraDelivery,
  type JiraReceipt,
  type JiraSite,
} from '../factory-jira.js';
import { IntegrationLedgerStore } from '../integration-ledger.js';
import { currentJiraDelegations, JiraDelegationStore, jiraDelegationKey, type JiraDelegationRecord } from '../jira-delegations.js';
import type { JiraMirrorDeps } from '../jira-mirror-service.js';

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const SITE_A = 'https://a.atlassian.net';
const SITE_B = 'https://b.atlassian.net';
const DANA = { accountId: 'acc-dana', displayName: 'Dana Kim', accountType: 'atlassian' };
const MALLORY = { accountId: 'acc-mallory', displayName: 'Mallory', accountType: 'atlassian' };
const fakeToken = ['fake', 'jira', 'token'].join('-');

const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

interface Launch {
  readonly args: readonly string[];
  readonly cwd: string;
  exit(code: number, waitForIdle?: boolean): Promise<void>;
}

interface FakeIssue {
  key: string;
  labels: string[];
  histories: Array<Record<string, unknown>>;
}

/** One Jira site: its issues and comments, and every request it answered. */
class FakeJira {
  readonly issues = new Map<string, FakeIssue>();
  readonly comments = new Map<string, Record<string, unknown>>();
  readonly requests: string[] = [];
  /** Answer this many requests with HTTP 429 first. */
  rateLimited = 0;

  constructor(readonly site: string) {}

  readonly fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    this.requests.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    if (this.rateLimited > 0) {
      this.rateLimited -= 1;
      return new Response('', { status: 429, headers: { 'Retry-After': '1' } });
    }
    const comment = /^\/rest\/api\/3\/issue\/([^/]+)\/comment\/(\d+)$/.exec(url.pathname);
    if (comment) {
      const found = this.comments.get(comment[2]!);
      return found && found['issue'] === comment[1] ? json(found) : new Response('', { status: 404 });
    }
    const issue = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(url.pathname);
    if (issue) {
      const found = this.issues.get(issue[1]!);
      return found ? json({ key: found.key, fields: { labels: found.labels }, changelog: { histories: found.histories } }) : new Response('', { status: 404 });
    }
    return new Response('', { status: 404 });
  });

  tracker(projectKey: string): JiraTracker {
    return new JiraTracker({
      credentials: { token: fakeToken, email: 'bot@example.com', site: this.site },
      projectKey,
      project: { deployment: 'cloud', site: this.site },
      fetchImpl: this.fetchImpl,
    });
  }

  /** The issue with the label `overdeck` added by `author` `msAgo` ago, in history `historyId`. */
  labelled(key: string, historyId: string, author: object = DANA, msAgo = 60_000): void {
    this.issues.set(key, {
      key,
      labels: ['overdeck'],
      histories: [{ id: historyId, author, created: at(msAgo), items: [{ field: 'labels', fromString: '', toString: 'overdeck' }] }],
    });
  }

  commented(key: string, id: string, text: string, author: object = DANA, extra: Record<string, unknown> = {}): void {
    if (!this.issues.has(key)) this.issues.set(key, { key, labels: [], histories: [] });
    const body = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
    this.comments.set(id, { issue: key, id, author, updateAuthor: author, body, created: at(30_000), updated: at(30_000), ...extra });
  }
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function target(projectKey: string, allowed = [{ id: 'acc-dana', name: 'Dana Kim' }]): JiraTriggerTarget {
  return { kind: 'jira', projectKey, startLabel: 'overdeck', allowedActors: allowed };
}

const label = (issue: string): JiraDelivery => ({ event: 'label', issue, comment: null });
const comment = (issue: string, id: string): JiraDelivery => ({ event: 'comment', issue, comment: id });

/** One machine: the Jira sites, the projects and agents, and everything that happened. */
class World {
  readonly jiraA = new FakeJira(SITE_A);
  readonly jiraB = new FakeJira(SITE_B);
  /** `web` owns the prefix WEB; `web-b` on site B also uses WEB. */
  readonly siteA: JiraSite = { target: target('web'), prefix: 'WEB', tracker: this.jiraA.tracker('WEB') };
  readonly siteB: JiraSite = { target: target('web-b'), prefix: 'WEB', tracker: this.jiraB.tracker('WEB') };
  agentAction: WorkAgentAction = 'start';
  /** What deps.now() answers. */
  clock = NOW;
  questions: PendingQuestion[] = [];
  readonly answer = vi.fn<JiraDelegationDeps['answerQuestion']>(async () => ({ body: {} }));
  readonly message = vi.fn<JiraDelegationDeps['messageAgent']>(async () => ({ delivered: true, queuedToMail: false }));
  readonly launches: Launch[] = [];
  readonly refreshed: string[] = [];
  readonly lines: string[] = [];
  runtime = new JiraDelegationRuntime();
  ledger: IntegrationLedgerStore;
  store: JiraDelegationStore;
  private ids = 0;

  constructor(readonly home: string) {
    this.ledger = new IntegrationLedgerStore(() => join(home, 'ledger.json'));
    this.store = new JiraDelegationStore(() => join(home, 'jira-delegations.json'));
  }

  /** A dashboard restart: new process memory over the same files. */
  restart(): void {
    this.ledger = new IntegrationLedgerStore(() => join(this.home, 'ledger.json'));
    this.store = new JiraDelegationStore(() => join(this.home, 'jira-delegations.json'));
    this.runtime = new JiraDelegationRuntime();
  }

  deps(): JiraDelegationDeps {
    return {
      gate: OPEN_GATE,
      owner: async () => ({ id: null, name: null }),
      siteOf: async () => ({ status: 410, body: {} }),
      triggers: async () => [],
      ledger: () => this.ledger,
      store: () => this.store,
      resolveProject: async (issueId, site) => (issueId.startsWith('WEB-') && site.target.projectKey === 'web' ? { projectKey: 'web', projectPath: '/projects/web' } : 'prefix_conflict'),
      issueLink: (issueId) => `https://box.tail1234.ts.net/issues/${issueId}`,
      workAgentAction: async () => this.agentAction,
      runningAgent: async () => 'agent-web-1',
      pendingQuestions: async () => this.questions,
      answerQuestion: this.answer,
      messageAgent: this.message,
      launch: async (args, { cwd }) => {
        let exit!: (code: number, waitForIdle?: boolean) => Promise<void>;
        const completion = new Promise<void>((resolve, reject) => {
          exit = async (code, waitForIdle = true) => {
            if (code === 0) resolve();
            else reject(new Error(`exit ${code}`));
            if (waitForIdle) await this.runtime.idle();
          };
        });
        this.launches.push({ args, cwd, exit });
        return { completion };
      },
      refresh: (key) => this.refreshed.push(key),
      now: () => this.clock,
      newId: () => `00000000-0000-4000-8000-${String((this.ids += 1)).padStart(12, '0')}`,
      log: (line) => this.lines.push(line),
      runtime: this.runtime,
    };
  }

  deliver(site: JiraSite, delivery: JiraDelivery): Promise<JiraReceipt> {
    return delegateJira(site, delivery, this.deps());
  }

  commands(): (readonly string[])[] {
    return this.launches.map((launch) => launch.args);
  }

  record(site: string, issue = 'WEB-1'): Promise<JiraDelegationRecord | null> {
    return this.store.get(jiraDelegationKey(site, issue));
  }

  async requests(): Promise<readonly { provider: string; installationId: string; actorId: string; disposition: string }[]> {
    return (await this.ledger.snapshot()).requests;
  }
}

let home: string;
let world: World;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'factory-jira-'));
  world = new World(home);
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(home, { recursive: true, force: true });
});

describe('parseJiraDelivery', () => {
  it('reads the label and comment bodies the automation rules send', () => {
    expect(parseJiraDelivery(Buffer.from('{"v":1,"event":"label","issue":"web-12"}'))).toEqual({ event: 'label', issue: 'WEB-12', comment: null });
    expect(parseJiraDelivery(Buffer.from('{"v":1,"event":"comment","issue":"WEB-12","comment":"10042"}'))).toEqual({
      event: 'comment',
      issue: 'WEB-12',
      comment: '10042',
    });
  });

  it('accepts the bodies the two automation rules send once Jira fills in the smart values (AC-3)', () => {
    const [start, comments] = jiraAutomationRules({ startLabel: 'overdeck' }, 'https://box.example.ts.net:8443/hooks/trg_1/x');
    const fill = (body: string) => Buffer.from(body.replace('{{issue.key}}', 'ACME-12').replace('{{comment.id}}', '10042'));
    expect(parseJiraDelivery(fill(start!.body))).toEqual({ event: 'label', issue: 'ACME-12', comment: null });
    expect(parseJiraDelivery(fill(comments!.body))).toEqual({ event: 'comment', issue: 'ACME-12', comment: '10042' });
  });

  it('refuses a body over 16 KiB, a non-object, another version and a key that is not letters and a number', () => {
    for (const body of [
      `{"v":1,"event":"label","issue":"WEB-1","pad":"${'x'.repeat(16 * 1024)}"}`,
      '[1]',
      'not json',
      '{"v":2,"event":"label","issue":"WEB-1"}',
      '{"v":1,"event":"label","issue":"WEB1-1"}',
      '{"v":1,"event":"label","issue":"{{issue.key}}"}',
      '{"v":1,"issue":"WEB-1"}',
    ]) {
      expect(parseJiraDelivery(Buffer.from(body))).toBeNull();
    }
  });
});

describe('delegateJira intake (PAN-6508)', () => {
  it('reads and starts as work of its ticket, also in low-data mode (PAN-7796)', async () => {
    world.jiraA.labelled('WEB-1', '500');
    const deps = world.deps();
    const seen: unknown[] = [];
    setDataModeState({ setting: 'auto', low: true, reason: 'iPhone hotspot' });
    try {
      const receipt = await delegateJira(world.siteA, label('WEB-1'), {
        ...deps, workAgentAction: async (issueId) => { seen.push(currentGitHubEvent()?.kind, currentGitHubEvent()?.subject); return deps.workAgentAction(issueId); },
      });
      expect(receipt).toEqual({ kind: 'done', outcome: 'started', issue: 'WEB-1' });
    } finally {
      resetDataModeForTests();
    }
    expect(seen).toEqual(['issue-write', 'WEB-1']);
  });

  it('jira applies the configured behavior', async () => {
    // Two sites use the key WEB with the same history id; only site A's project owns the prefix.
    world.jiraA.labelled('WEB-1', '500');
    world.jiraB.labelled('WEB-1', '500');

    const fromA = await world.deliver(world.siteA, label('WEB-1'));
    const fromB = await world.deliver(world.siteB, label('WEB-1'));

    expect(fromA).toEqual({ kind: 'done', outcome: 'started', issue: 'WEB-1' });
    expect(fromB).toEqual({ kind: 'failed', outcome: 'prefix_conflict', issue: 'WEB-1' });
    expect(world.commands()).toEqual([['start', 'WEB-1', '--plan', 'auto']]);
    expect(world.launches[0]!.cwd).toBe('/projects/web');
    expect(await world.record(SITE_A)).toMatchObject({ site: SITE_A, projectKey: 'web', state: 'started', note: 'starting', requestedBy: { id: 'acc-dana', name: 'Dana Kim' } });
    expect(await world.record(SITE_B)).toMatchObject({ site: SITE_B, projectKey: 'web-b', state: 'refused', note: 'prefix_conflict' });
    expect(world.jiraA.requests.every((path) => path.includes('WEB-1'))).toBe(true);
    expect(world.jiraB.requests).toHaveLength(1);
    const requests = await world.requests();
    expect(requests).toEqual([expect.objectContaining({ provider: 'jira', installationId: SITE_B, disposition: 'dashboard' })]);

    // The same label change again, and a second automation rule after a restart: one run.
    expect(await world.deliver(world.siteA, label('WEB-1'))).toEqual({ kind: 'duplicate' });
    world.restart();
    expect(await world.deliver(world.siteA, label('WEB-1'))).toEqual({ kind: 'duplicate' });
    expect(world.commands()).toHaveLength(1);
    // The recorded site-B request survives the restart too.
    expect(await world.requests()).toEqual([expect.objectContaining({ provider: 'jira', installationId: SITE_B, disposition: 'dashboard' })]);

    // A person who is not allowed: recorded once, nothing launched, the record says why.
    world.jiraA.labelled('WEB-2', '600', MALLORY);
    expect(await world.deliver(world.siteA, label('WEB-2'))).toEqual({ kind: 'failed', outcome: 'not_allowed', issue: 'WEB-2' });
    expect(await world.deliver(world.siteA, label('WEB-2'))).toEqual({ kind: 'duplicate' });
    expect(world.commands()).toHaveLength(1);
    expect(await world.record(SITE_A, 'WEB-2')).toMatchObject({ state: 'refused', note: 'not_allowed', requestedBy: { id: 'acc-mallory' } });
    expect((await world.requests()).filter((request) => request.actorId === 'acc-mallory')).toHaveLength(1);

    // Jira answers 429 on all four tries: unavailable, nothing claimed; the next delivery starts one run.
    world.jiraA.labelled('WEB-3', '700');
    world.jiraA.rateLimited = 4;
    vi.useFakeTimers();
    const limited = world.deliver(world.siteA, label('WEB-3'));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await limited).toEqual({ kind: 'unavailable', reason: 'jira_unavailable', retryAfterSeconds: 60 });
    vi.useRealTimers();
    expect(await world.record(SITE_A, 'WEB-3')).toBeNull();
    expect(await world.deliver(world.siteA, label('WEB-3'))).toEqual({ kind: 'done', outcome: 'started', issue: 'WEB-3' });
    expect(world.commands()).toEqual([['start', 'WEB-1', '--plan', 'auto'], ['start', 'WEB-3', '--plan', 'auto']]);
  });

  it('dispatches nothing and writes no record for an event Jira cannot prove', async () => {
    const before = (await world.ledger.snapshot()).ledger.audit.length;
    world.jiraA.labelled('WEB-1', '500');
    world.jiraA.commented('WEB-1', '901', '/overdeck stop', DANA, { updateAuthor: MALLORY });
    world.jiraA.labelled('WEB-4', '501', DANA, 24 * 3_600_000 + 6 * 60_000);
    world.jiraA.issues.set('WEB-5', { key: 'APP-9', labels: ['overdeck'], histories: [] });
    world.jiraA.labelled('WEB-6', '502');
    world.jiraA.issues.get('WEB-6')!.labels = [];

    const receipts = [
      await world.deliver(world.siteA, comment('WEB-1', '999')),
      await world.deliver(world.siteA, comment('WEB-1', '901')),
      await world.deliver(world.siteA, label('WEB-5')),
      await world.deliver(world.siteA, { event: 'mention', issue: 'WEB-1', comment: null }),
      await world.deliver(world.siteA, label('WEB-4')),
      await world.deliver(world.siteA, label('WEB-6')),
      await world.deliver(world.siteA, label('APP-1')),
    ];

    expect(receipts.map((receipt) => (receipt.kind === 'unproven' ? receipt.reason : receipt.kind))).toEqual([
      'not_found',
      'edited',
      'moved',
      'unsupported_event',
      'stale',
      'no_label',
      'project_mismatch',
    ]);
    for (const receipt of receipts) {
      expect(receipt).toMatchObject({ kind: 'unproven', url: expect.stringMatching(/^https:\/\/box\.tail1234\.ts\.net\/issues\//) });
    }
    expect(world.launches).toEqual([]);
    for (const issue of ['WEB-1', 'WEB-4', 'WEB-5', 'WEB-6', 'APP-1']) expect(await world.record(SITE_A, issue)).toBeNull();
    expect((await world.ledger.snapshot()).ledger.audit.length - before).toBe(receipts.length);
    expect(await world.requests()).toEqual([]);
  });

  it('ignores a comment that is not a command, and refuses to read without the primary ledger', async () => {
    world.jiraA.commented('WEB-1', '902', 'Looks good to me');
    expect(await world.deliver(world.siteA, comment('WEB-1', '902'))).toEqual({ kind: 'ignored' });

    world.jiraA.labelled('WEB-1', '500');
    const deps = { ...world.deps(), ledger: () => null };
    expect(await delegateJira(world.siteA, label('WEB-1'), deps)).toEqual({ kind: 'unavailable', reason: 'not_primary', retryAfterSeconds: 300 });
    expect(world.launches).toEqual([]);
  });

  it('joins a running run without a second launch, and ends the run when the start command fails', async () => {
    world.jiraA.labelled('WEB-1', '500');
    world.jiraA.commented('WEB-1', '903', '/overdeck start');
    await world.deliver(world.siteA, label('WEB-1'));
    const first = await world.record(SITE_A);

    expect(await world.deliver(world.siteA, comment('WEB-1', '903'))).toEqual({ kind: 'done', outcome: 'attached', issue: 'WEB-1' });
    expect(world.commands()).toHaveLength(1);
    expect(await world.record(SITE_A)).toMatchObject({ runId: first!.runId, runStartedAt: first!.runStartedAt, note: 'already_running' });

    await world.launches[0]!.exit(1);
    expect(await world.record(SITE_A)).toMatchObject({ state: 'failed', note: 'start_failed' });
  });

  it('restarts the agent inside the same run when the record says started but the agent is gone', async () => {
    world.jiraA.labelled('WEB-1', '500');
    world.jiraA.commented('WEB-1', '904', '/overdeck start');
    await world.deliver(world.siteA, label('WEB-1'));
    await world.launches[0]!.exit(0);
    const run = await world.record(SITE_A);

    world.agentAction = 'resume';
    expect(await world.deliver(world.siteA, comment('WEB-1', '904'))).toEqual({ kind: 'done', outcome: 'resumed', issue: 'WEB-1' });
    expect(world.commands()).toEqual([['start', 'WEB-1', '--plan', 'auto'], ['resume', 'WEB-1']]);
    expect(await world.record(SITE_A)).toMatchObject({ runId: run!.runId, runStartedAt: run!.runStartedAt, state: 'started', note: 'resuming' });
  });

  it('opens a run that joins an agent started from the dashboard, and resumes a stopped agent', async () => {
    world.agentAction = 'running';
    world.jiraA.labelled('WEB-1', '500');
    expect(await world.deliver(world.siteA, label('WEB-1'))).toEqual({ kind: 'done', outcome: 'attached', issue: 'WEB-1' });
    expect(await world.record(SITE_A)).toMatchObject({ state: 'started', note: 'already_running' });

    world.agentAction = 'resume';
    world.jiraA.labelled('WEB-2', '501');
    expect(await world.deliver(world.siteA, label('WEB-2'))).toEqual({ kind: 'done', outcome: 'resumed', issue: 'WEB-2' });
    expect(world.commands()).toEqual([['resume', 'WEB-2']]);
  });

  it('frees the event when the record cannot be written, so the next delivery runs it', async () => {
    world.jiraA.labelled('WEB-1', '500');
    const broken = { ...world.deps(), store: () => ({ get: world.store.get.bind(world.store), update: async () => { throw new Error('disk full'); } }) };
    expect(await delegateJira(world.siteA, label('WEB-1'), broken)).toEqual({ kind: 'unavailable', reason: 'local_failure', retryAfterSeconds: 300 });
    expect(world.launches).toEqual([]);
    expect(await world.deliver(world.siteA, label('WEB-1'))).toEqual({ kind: 'done', outcome: 'started', issue: 'WEB-1' });
  });
});

function question(toolId: string): PendingQuestion {
  return {
    toolId,
    timestamp: '2026-12-15T11:59:00.000Z',
    questions: [{ question: 'Which database?', header: 'DB', multiSelect: false, options: [{ label: 'Postgres', description: '' }, { label: 'SQLite', description: '' }] }],
  };
}

describe('Jira stop and replies (PAN-6508 WI-7)', () => {
  /** A run started from a label two minutes before NOW; comments are made 30 s before NOW. */
  async function startedRun(): Promise<JiraDelegationRecord> {
    world.jiraA.labelled('WEB-1', '500', DANA, 0);
    world.clock = NOW - 120_000;
    world.jiraA.issues.get('WEB-1')!.histories[0]!['created'] = at(120_000);
    expect(await world.deliver(world.siteA, label('WEB-1'))).toMatchObject({ outcome: 'started' });
    world.clock = NOW;
    return (await world.record(SITE_A))!;
  }

  it('jira preserves state on refusal or retry', async () => {
    // Control: a trigger without the Jira target takes its own path and never reaches Jira.
    _resetTriggerRateLimitsForTests();
    const delegate = vi.fn();
    const conversationTrigger: TriggerRecord = {
      id: 'trg_000000000001',
      name: 'ci',
      secretHash: hashUrlSecret('a'.repeat(64)),
      target: { kind: 'conversation', conversation: '20261101-0001' },
      template: null,
      verify: 'none',
      signingSecret: null,
      createdAt: '2026-11-01T00:00:00.000Z',
    };
    const sendMessage = vi.fn(async () => ({ status: 200, body: {} }));
    const control = await deliverTriggerEvent(
      { triggerId: conversationTrigger.id, urlSecret: 'a'.repeat(64), headers: {}, rawBody: Buffer.from('{"v":1,"event":"label","issue":"WEB-1"}') },
      {
        readTriggers: async () => [conversationTrigger],
        now: () => NOW,
        pendingInputKinds: async () => [],
        sendMessage,
        startConversation: vi.fn(),
        log: () => undefined,
        replayGuard: new SignedReplayGuard(REPLAY_SCOPES.triggers, () => join(home, 'replays.json')),
        delegateJira: delegate,
      },
    );
    expect(control.status).toBe(202);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(delegate).not.toHaveBeenCalled();
    expect(world.jiraA.requests).toEqual([]);

    // A stop written before the current run started stops nothing; the run stays started.
    world.jiraA.commented('WEB-1', '800', '/overdeck stop');
    world.jiraA.comments.get('800')!['created'] = at(300_000);
    const run = await startedRun();
    expect(await world.deliver(world.siteA, comment('WEB-1', '800'))).toEqual({ kind: 'failed', outcome: 'nothing_to_stop', issue: 'WEB-1' });
    expect(await world.record(SITE_A)).toMatchObject({ runId: run.runId, state: 'started', note: 'nothing_to_stop' });

    // An unproven sender (someone else edited the stop) and a repeat change nothing.
    world.jiraA.commented('WEB-1', '801', '/overdeck stop', DANA, { updateAuthor: MALLORY });
    expect(await world.deliver(world.siteA, comment('WEB-1', '801'))).toMatchObject({ kind: 'unproven', reason: 'edited' });
    expect(await world.deliver(world.siteA, comment('WEB-1', '800'))).toEqual({ kind: 'duplicate' });
    expect(world.commands()).toEqual([['start', 'WEB-1', '--plan', 'auto']]);
    expect(await world.record(SITE_A)).toMatchObject({ runId: run.runId, state: 'started' });

    // A real stop waits for the start, launches pan kill once, and ends the run when it exits 0.
    world.jiraA.commented('WEB-1', '802', '/overdeck stop');
    expect(await world.deliver(world.siteA, comment('WEB-1', '802'))).toEqual({ kind: 'done', outcome: 'stopping', issue: 'WEB-1' });
    expect(world.commands()).toHaveLength(1);
    // The stop follower waits for the kill, so the start's exit must not wait for idle.
    await world.launches[0]!.exit(0, false);
    await eventually(() => expect(world.commands()).toEqual([['start', 'WEB-1', '--plan', 'auto'], ['kill', 'WEB-1']]));
    await world.launches[1]!.exit(0);
    expect(await world.record(SITE_A)).toMatchObject({ runId: run.runId, state: 'stopped', note: 'stopped' });
    expect(await world.deliver(world.siteA, comment('WEB-1', '802'))).toEqual({ kind: 'duplicate' });
    expect(world.commands()).toHaveLength(2);

    // A reply with no run notes no_run and messages nobody.
    world.jiraA.commented('WEB-1', '803', '/overdeck use Postgres');
    expect(await world.deliver(world.siteA, comment('WEB-1', '803'))).toEqual({ kind: 'failed', outcome: 'no_run', issue: 'WEB-1' });
    expect(world.message).not.toHaveBeenCalled();
    expect(world.answer).not.toHaveBeenCalled();
  });

  it('answers a posted question with the option a reply names, and sends other text as one message', async () => {
    await startedRun();
    await world.launches[0]!.exit(0);
    world.questions = [question('toolu_1')];
    await world.store.update(jiraDelegationKey(SITE_A, 'WEB-1'), (current) => ({ ...current!, question: { toolId: 'toolu_1', postedAt: NOW - 60_000 } }), NOW);

    world.jiraA.commented('WEB-1', '810', '/overdeck 1');
    expect(await world.deliver(world.siteA, comment('WEB-1', '810'))).toEqual({ kind: 'done', outcome: 'reply_queued', issue: 'WEB-1' });
    await world.runtime.idle();
    expect(world.answer).toHaveBeenCalledTimes(1);
    expect(world.answer).toHaveBeenCalledWith('agent-web-1', { answers: ['Postgres'], toolUseId: 'toolu_1' });
    expect(await world.record(SITE_A)).toMatchObject({ question: null, note: 'answer_sent' });

    world.jiraA.commented('WEB-1', '811', 'overdeck: also add an index');
    await world.deliver(world.siteA, comment('WEB-1', '811'));
    await world.runtime.idle();
    expect(world.message).toHaveBeenCalledTimes(1);
    const [agentId, text, caller, opts] = world.message.mock.calls[0]!;
    expect([agentId, caller, opts]).toEqual(['agent-web-1', 'jira-reply', { dedupKey: 'jira:comment:811' }]);
    expect(text).toContain('source=jira');
    expect(text).toContain('also add an index');
    expect(await world.deliver(world.siteA, comment('WEB-1', '811'))).toEqual({ kind: 'duplicate' });
    await world.runtime.idle();
    expect(world.message).toHaveBeenCalledTimes(1);
    expect(world.answer).toHaveBeenCalledTimes(1);
  });

  it('never answers a pan ask decision from Jira: the reply reaches the agent only as a message', async () => {
    await startedRun();
    await world.launches[0]!.exit(0);
    world.questions = [question('operator-decision:abc')];
    await world.store.update(jiraDelegationKey(SITE_A, 'WEB-1'), (current) => ({ ...current!, question: { toolId: 'operator-decision:abc', postedAt: NOW - 60_000 } }), NOW);

    world.jiraA.commented('WEB-1', '820', '/overdeck 1');
    await world.deliver(world.siteA, comment('WEB-1', '820'));
    await world.runtime.idle();

    expect(world.answer).not.toHaveBeenCalled();
    expect(world.message).toHaveBeenCalledTimes(1);
    expect(await world.record(SITE_A)).toMatchObject({ note: 'message_sent' });
  });

  it('notes usage help for a bare /overdeck and launches nothing', async () => {
    await startedRun();
    world.jiraA.commented('WEB-1', '830', '/overdeck');
    expect(await world.deliver(world.siteA, comment('WEB-1', '830'))).toEqual({ kind: 'failed', outcome: 'usage', issue: 'WEB-1' });
    expect(await world.record(SITE_A)).toMatchObject({ state: 'started', note: 'usage' });
    expect(world.commands()).toHaveLength(1);
  });

  it('records an unsupported word for the dashboard without running it', async () => {
    await startedRun();
    world.jiraA.commented('WEB-1', '840', '/overdeck merge');
    expect(await world.deliver(world.siteA, comment('WEB-1', '840'))).toEqual({ kind: 'failed', outcome: 'unsupported', issue: 'WEB-1' });
    expect(await world.record(SITE_A)).toMatchObject({ state: 'started', note: 'unsupported' });
    expect((await world.requests()).map((request) => request.disposition)).toEqual(['dashboard']);
  });

  it('keeps a Slack mention of a GitHub issue on the Slack adapter and sends no Jira request', () => {
    const body = {
      type: 'event_callback',
      team_id: 'T1',
      api_app_id: 'A1',
      event_id: 'Ev1',
      event_time: 1_700_000_000,
      event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: '1700000000.000100', text: '<@UAPP> please fix <https://github.com/acme/web/issues/42|acme/web#42>' },
    };
    const result = decodeDelegation(
      { v: 2, eventId: '0f8fad5b-d9cb-469f-a165-70867728950e', provider: 'slack', installationId: 'T1', receivedAt: 1_700_000_000_000, actorId: 'U1', body: JSON.stringify(body) },
      { provider: 'slack', installationId: 'T1' },
    );
    expect(result).toMatchObject({ ok: true, command: { provider: 'slack', subject: { tracker: 'github', ref: 'acme/web#42' }, replyTo: { kind: 'slack-thread' } } });
    expect(world.jiraA.requests).toEqual([]);
    expect(world.jiraB.requests).toEqual([]);
  });
});

describe('a prefix that several projects share (PAN-7807)', () => {
  const credentials = { JIRA_API_TOKEN: fakeToken, JIRA_EMAIL: 'bot@example.com' };
  const shared = { tracker: 'jira' as const, issue_prefix: 'ACME', jira: { site: SITE_A, deployment: 'cloud' as const } };
  let cleanup: () => void;
  beforeEach(() => {
    for (const [name, value] of Object.entries(credentials)) vi.stubEnv(name, value);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
  });

  const trigger = (jira: FakeJira): JiraSite => ({ target: target('analytics'), prefix: 'ACME', tracker: jira.tracker('ACME') });
  const deliver = (site: JiraSite, issue: string) => {
    const { resolveProject } = jiraDelegationDeps({ issueLink: () => '', refresh: () => {} });
    return delegateJira(site, label(issue), { ...world.deps(), resolveProject });
  };

  it('runs a ticket in its home, whichever project the trigger names', async () => {
    cleanup = seedSharedPrefix({ analytics: shared, monolith: shared }, { 'ACME-3': 'monolith' });
    world.jiraA.labelled('ACME-3', '500');

    expect(await deliver(trigger(world.jiraA), 'ACME-3')).toEqual({ kind: 'done', outcome: 'started', issue: 'ACME-3' });
    expect(world.launches.map(({ args, cwd }) => [args, cwd])).toEqual([[['start', 'ACME-3', '--plan', 'auto'], '/nowhere/monolith']]);
    expect(await world.record(SITE_A, 'ACME-3')).toMatchObject({ projectKey: 'monolith', state: 'started' });
  });

  it('starts nothing for a ticket without a home and notes why', async () => {
    cleanup = seedSharedPrefix({ analytics: shared, monolith: shared });
    world.jiraA.labelled('ACME-4', '501');

    expect(await deliver(trigger(world.jiraA), 'ACME-4')).toEqual({ kind: 'failed', outcome: 'no_home', issue: 'ACME-4' });
    expect(world.launches).toEqual([]);
    expect(await world.record(SITE_A, 'ACME-4')).toMatchObject({ projectKey: 'analytics', state: 'refused', note: 'no_home' });
  });

  it('keeps refusing a trigger whose project claims another prefix or has the key on another Jira site', async () => {
    cleanup = seedSharedPrefix(
      { monolith: shared, analytics: { ...shared, jira: { ...shared.jira, site: SITE_B } }, web: { ...shared, issue_prefix: 'WEB' } },
      { 'ACME-3': 'monolith' },
    );
    world.jiraA.labelled('ACME-3', '500');
    world.jiraB.labelled('ACME-3', '500');

    expect(await deliver({ ...trigger(world.jiraA), target: target('web') }, 'ACME-3')).toMatchObject({ outcome: 'prefix_conflict' });
    expect(await deliver(trigger(world.jiraB), 'ACME-3')).toMatchObject({ outcome: 'prefix_conflict' });
    expect(world.launches).toEqual([]);
  });
});

describe('Jira delivery and boot (PAN-6508 WI-9)', () => {
  const body = (value: object) => Buffer.from(JSON.stringify(value));

  it('answers 400 for a body that is not a Jira delivery and reads nothing from Jira', async () => {
    const siteOf = vi.fn(async () => world.siteA);
    for (const raw of [Buffer.from('nope'), body({ v: 2, event: 'label', issue: 'WEB-1' }), body({ v: 1, event: 'label', issue: 'web' })]) {
      expect(await deliverJira(world.siteA.target, raw, world.deps(), siteOf)).toEqual({ status: 400, body: { error: 'invalid Jira delivery' } });
    }
    expect(siteOf).not.toHaveBeenCalled();
    expect(world.jiraA.requests).toEqual([]);
  });

  it('maps each receipt to its status and body', async () => {
    const siteOf = async () => world.siteA;
    const deliver = (value: object) => deliverJira(world.siteA.target, body(value), world.deps(), siteOf);
    world.jiraA.labelled('WEB-1', '500');
    world.jiraA.commented('WEB-1', '900', 'Nice');

    expect(await deliver({ v: 1, event: 'label', issue: 'WEB-1' })).toEqual({ status: 202, body: { outcome: 'started', issue: 'WEB-1' } });
    expect(await deliver({ v: 1, event: 'label', issue: 'WEB-1' })).toEqual({ status: 200, body: { duplicate: true } });
    expect(await deliver({ v: 1, event: 'comment', issue: 'WEB-1', comment: '900' })).toEqual({ status: 200, body: { ignored: true } });
    expect(await deliver({ v: 1, event: 'mention', issue: 'WEB-1' })).toEqual({
      status: 202,
      body: { outcome: 'unproven', reason: 'unsupported_event', url: 'https://box.tail1234.ts.net/issues/WEB-1' },
    });
    world.jiraA.rateLimited = 99;
    vi.useFakeTimers();
    const limited = deliver({ v: 1, event: 'label', issue: 'WEB-2' });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await limited).toEqual({ status: 503, body: { error: 'Jira is not available' }, retryAfterSeconds: 60 });
    vi.useRealTimers();
    const gone = { status: 410, body: { error: 'target gone' } };
    expect(await deliverJira(world.siteA.target, body({ v: 1, event: 'label', issue: 'WEB-1' }), world.deps(), async () => gone)).toBe(gone);
  });

  it('tells the mirror whether a start it launched still runs (PAN-7729)', async () => {
    const startMirror = vi.fn((_deps: JiraMirrorDeps) => ({ reconcileNow: vi.fn(async () => undefined), stop: vi.fn() }));
    startJiraDelegation({ store: world.store, startMirror });
    const { startInFlight } = startMirror.mock.calls[0]![0];
    const { runtime } = jiraDelegationDeps({ issueLink: () => '', refresh: () => undefined });
    let exit!: () => void;
    try {
      expect(startInFlight!('WEB-7729')).toBe(false);
      const entry = runtime.inflight.track('WEB-7729', new Promise<void>((resolve) => { exit = resolve; }));
      expect(startInFlight!('WEB-7729')).toBe(true);
      exit();
      await entry.settled;
      await Promise.resolve();
      expect(startInFlight!('WEB-7729')).toBe(false);
    } finally {
      stopJiraDelegation();
    }
  });

  it('starts and stops the store, the mirror and the port together', async () => {
    const stop = vi.fn();
    const startMirror = vi.fn(() => ({ reconcileNow: vi.fn(async () => undefined), stop }));

    const port = startJiraDelegation({ store: world.store, startMirror });

    expect(currentJiraDelegation()).toBe(port);
    expect(currentJiraDelegations()).toBe(world.store);
    expect(startMirror).toHaveBeenCalledWith(expect.objectContaining({ store: world.store }));
    stopJiraDelegation();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(currentJiraDelegation()).toBeNull();
    expect(currentJiraDelegations()).toBeNull();
  });
});

it('leaves a label and a comment on an issue of another dashboard to that dashboard, unread (PAN-7850)', async () => {
  const restore = usersHomeInUse();
  // Any read or write of Jira would throw here.
  const site: JiraSite = { ...world.siteA, tracker: null as never };
  try {
    await expect(world.deliver(site, label('WEB-1'))).resolves.toEqual({ kind: 'ignored', reason: 'elsewhere' });
    await expect(world.deliver(site, comment('WEB-1', '10042'))).resolves.toEqual({ kind: 'ignored', reason: 'elsewhere' });
    expect(world.launches).toEqual([]);
    expect(world.message).not.toHaveBeenCalled();
    expect(await world.record(SITE_A)).toBeNull();
  } finally {
    restore();
  }
});
