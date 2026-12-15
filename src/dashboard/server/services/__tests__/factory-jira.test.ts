/**
 * PAN-6508 WI-6, WI-7: the Jira intake against the real ledger and record store on temporary
 * paths, real JiraTrackers whose fetch is faked per site, and a fake launcher whose commands each
 * test ends by hand. No process, network or projects.yaml is touched.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PendingQuestion } from '../../../../lib/agent-enrichment.js';
import { JiraTracker } from '../../../../lib/tracker/jira.js';
import type { JiraTriggerTarget } from '../../../../lib/triggers/store.js';
import type { WorkAgentAction } from '../delegation-agents.js';
import {
  delegateJira,
  JiraDelegationRuntime,
  parseJiraDelivery,
  type JiraDelegationDeps,
  type JiraDelivery,
  type JiraReceipt,
  type JiraSite,
} from '../factory-jira.js';
import { IntegrationLedgerStore } from '../integration-ledger.js';
import { JiraDelegationStore, jiraDelegationKey, type JiraDelegationRecord } from '../jira-delegations.js';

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
  exit(code: number): Promise<void>;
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
      ledger: () => this.ledger,
      store: () => this.store,
      resolveProject: (issueId) => (issueId.startsWith('WEB-') ? { projectKey: 'web', projectPath: '/projects/web' } : null),
      issueLink: (issueId) => `https://box.tail1234.ts.net/issues/${issueId}`,
      workAgentAction: async () => this.agentAction,
      runningAgent: async () => 'agent-web-1',
      pendingQuestions: async () => this.questions,
      answerQuestion: this.answer,
      messageAgent: this.message,
      launch: async (args, { cwd }) => {
        let exit!: (code: number) => Promise<void>;
        const completion = new Promise<void>((resolve, reject) => {
          exit = async (code) => {
            if (code === 0) resolve();
            else reject(new Error(`exit ${code}`));
            await this.runtime.idle();
          };
        });
        this.launches.push({ args, cwd, exit });
        return { completion };
      },
      refresh: (key) => this.refreshed.push(key),
      now: () => NOW,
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
