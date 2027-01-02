/**
 * PAN-6148: the Linear Agent Session mirror. `describe('mirrorLinear')` covers the pure mapping
 * (WI-4): the plan status table, questions, progress, the terminal rules and mark keys. The service
 * tests (WI-5) drive `startLinearMirror` with fake timers, a fake event store, a fake Linear API, and
 * a session map and ledger on a temp path.
 */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentEnrichmentChangedEvent, DerivedIssueState } from '@overdeck/contracts';

import type { StoredEvent } from '../../event-store.js';

import type { XBriefDocument, XBriefItem } from '../../../../lib/xbrief/types.js';
import {
  ANSWER_HINT,
  type MirrorFacts,
  type MirrorOp,
  mirrorLinear,
  PLAN_MAX_STEPS,
  planHash,
  planSteps,
  type ProgressMemo,
  questionsFromEnrichment,
  stepStatus,
} from '../factory-linearUpdates.js';
import type { IntegrationTokens } from '../integration-tokens.js';
import {
  type LinearActivity,
  type LinearAgentApi,
  LinearApiError,
  type LinearPlanStep,
  type LinearSessionUpdate,
} from '../linear-agent-api.js';
import { emptyMirrorEntry, LinearMirrorLedger, type MirrorEntry, withKey } from '../linear-mirror-ledger.js';
import { EVENT_DEBOUNCE_MS, type LinearMirror, startLinearMirror, TICK_MS } from '../linear-mirror-service.js';
import { LinearSessionStore } from '../linear-sessions.js';
import { QUESTION_OVERDUE_MS, WAITS_FOR_OPERATOR } from '../question-places.js';
import { NetworkPausedError } from '../../../../lib/network/network-call.js';

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const PR_URL = 'https://github.com/acme/web/pull/7';
const NO_PROGRESS: ProgressMemo = { signature: null, postedAt: null };

function derived(state: DerivedIssueState['state'], pr?: { url?: string; merged?: true }): DerivedIssueState {
  return {
    issueId: 'ENG-42',
    state,
    ...(pr
      ? {
          pr: {
            url: pr.url ?? PR_URL,
            number: 7,
            reviewState: 'pending',
            checks: 'green',
            mergeable: true,
            ...(pr.merged ? { merged: true } : {}),
          },
        }
      : {}),
  } as DerivedIssueState;
}

function facts(overrides: Partial<MirrorFacts> = {}): MirrorFacts {
  return { issueId: 'ENG-42', derived: null, plan: null, questions: [], showQuestions: true, errors: [], activity: null, mergeCompleted: false, ...overrides };
}

function entry(overrides: Partial<MirrorEntry> = {}): MirrorEntry {
  return { ...emptyMirrorEntry('sess-1', NOW - 1000), lastPostAt: NOW - 1000, ...overrides };
}

function run(input: { facts?: Partial<MirrorFacts>; entry?: Partial<MirrorEntry>; progress?: ProgressMemo; planDisabled?: boolean; now?: number }): MirrorOp[] {
  return mirrorLinear({
    facts: facts(input.facts),
    entry: entry(input.entry),
    progress: input.progress ?? NO_PROGRESS,
    planDisabled: input.planDisabled ?? false,
    now: input.now ?? NOW,
  });
}

function enrichment(
  toolUseId: string,
  questions: NonNullable<AgentEnrichmentChangedEvent['payload']['pendingAskUserQuestion']>['questions'],
): AgentEnrichmentChangedEvent['payload'] {
  return {
    agentId: 'agent-eng-42',
    issueId: 'ENG-42',
    pendingAskUserQuestion: { toolUseId, askedAt: '2026-12-14T12:00:00.000Z', questions },
  } as AgentEnrichmentChangedEvent['payload'];
}

function item(id: string, status: string, subItems = 0): XBriefItem {
  return {
    id,
    title: `Item ${id}`,
    status,
    items: Array.from({ length: subItems }, (_, index) => ({ id: `${id}.ac${index + 1}`, title: `AC ${index + 1}`, status: 'pending' })),
  } as XBriefItem;
}

function doc(items: XBriefItem[]): XBriefDocument {
  return { xBRIEFInfo: { version: '0.8' }, plan: { id: 'p', title: 'Plan', status: 'running', items, edges: [] } } as unknown as XBriefDocument;
}

describe('mirrorLinear', () => {
  it('maps xBRIEF statuses by the D-8 table and keeps only top-level items, at most 50', () => {
    expect(stepStatus('completed')).toBe('completed');
    expect(stepStatus('running')).toBe('inProgress');
    expect(stepStatus('in_progress')).toBe('inProgress');
    expect(stepStatus('cancelled')).toBe('canceled');
    for (const status of ['blocked', 'failed', 'pending', 'draft', 'proposed', 'approved', 'exploded', undefined]) {
      expect(stepStatus(status)).toBe('pending');
    }

    const steps = planSteps(doc([item('a', 'completed', 3), item('b', 'in_progress', 2)]));
    expect(steps).toEqual([
      { content: 'Item a', status: 'completed' },
      { content: 'Item b', status: 'inProgress' },
    ]);
    const many = planSteps(doc(Array.from({ length: PLAN_MAX_STEPS + 7 }, (_, index) => item(`i${index}`, 'pending'))));
    expect(many).toHaveLength(PLAN_MAX_STEPS);
    const long = planSteps(doc([{ ...item('x', 'pending'), title: 'y'.repeat(500) }]));
    expect(long[0]?.content.length).toBe(200);
  });

  it('emits one elicitation per question in order, with select only for single-choice questions', () => {
    const questions = questionsFromEnrichment(
      enrichment('toolu_1', [
        { question: 'Which database?', context: 'Both work.', options: [{ label: 'Postgres' }, { label: 'SQLite', description: 'local' }] },
        { question: 'Which checks?', multiSelect: true, options: [{ label: 'lint' }, { label: 'test' }] },
      ]),
    );
    expect(questions.map((question) => question.key)).toEqual(['q:toolu_1:0', 'q:toolu_1:1']);
    const ops = run({ facts: { questions } });
    const elicitations = ops.filter((op) => op.kind === 'question');
    expect(elicitations).toHaveLength(2);
    expect(elicitations[0]?.activity).toEqual({
      type: 'elicitation',
      body: `Which database?\n\nBoth work.\n\n${ANSWER_HINT}`,
      options: [
        { label: 'Postgres', value: 'Postgres' },
        { label: 'SQLite', value: 'SQLite' },
      ],
    });
    expect(elicitations[1]?.activity).toEqual({
      type: 'elicitation',
      body: `Which checks?\n\nOptions: lint, test.\n\n${ANSWER_HINT}`,
    });    for (const elicitation of elicitations) {
      expect(elicitation.activity).toMatchObject({ body: expect.stringMatching(/\n\nReply here to answer, or answer in the Overdeck dashboard on this machine\.$/) });
    }
  });

  it('mirrors a pan ask decision with its options', () => {
    const questions = questionsFromEnrichment(
      enrichment('operator-decision:od-1', [
        { question: 'How should I close out?', multiSelect: false, options: [{ label: 'Close now' }, { label: 'Hold' }] },
      ]),
    );
    const ops = run({ facts: { questions } });
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      kind: 'question',
      key: 'q:operator-decision:od-1:0',
      activity: { type: 'elicitation', options: [{ label: 'Close now', value: 'Close now' }, { label: 'Hold', value: 'Hold' }] },
    });
    expect(questionsFromEnrichment({ agentId: 'agent-eng-42' } as AgentEnrichmentChangedEvent['payload'])).toEqual([]);
  });

  it('shows nothing of a hidden question for 4 hours, and then one line for the set (PAN-8481)', () => {
    const questions = questionsFromEnrichment(
      enrichment('toolu_1', [{ question: 'Which key?', options: [{ label: 'The live one' }] }, { question: 'And then?', options: [] }]),
    );
    const input = { questions, showQuestions: false, derived: derived('working'), activity: { activity: 'working', tool: 'Bash', description: 'Run', at: NOW } } as const;
    const at = (now: number, keys: string[] = []) => run({ facts: input, entry: { lastState: 'working', lastPostAt: null, keys }, now });
    // The question is open, so nothing else is posted either.
    expect(at(NOW + QUESTION_OVERDUE_MS - 1)).toEqual([]);
    expect(at(NOW + QUESTION_OVERDUE_MS)).toEqual([{ kind: 'question', key: 'decision:toolu_1', activity: { type: 'thought', body: WAITS_FOR_OPERATOR } }]);
    expect(at(NOW + QUESTION_OVERDUE_MS, ['decision:toolu_1'])).toEqual([]);
    // Posted before the update: it waits there for its answer.
    expect(at(NOW + QUESTION_OVERDUE_MS, ['q:toolu_1:0', 'q:toolu_1:1'])).toEqual([]);
  });

  it('withholds the description of a non-allowlisted tool and posts no progress while a question is open', () => {
    const plan: LinearPlanStep[] = [
      { content: 'Write the client', status: 'completed' },
      { content: 'Write the mirror', status: 'inProgress' },
    ];
    const read = run({
      facts: { plan, activity: { activity: 'working', tool: 'Read', description: 'https://secret.example/path', at: NOW } },
      entry: { planHash: planHash(plan) },
    });
    const readProgress = read.find((op) => op.kind === 'progress');
    expect(readProgress?.activity).toEqual({ type: 'action', action: 'Read', parameter: 'Write the mirror', ephemeral: true });
    expect(JSON.stringify(read)).not.toContain('secret.example');

    const bash = run({ facts: { activity: { activity: 'working', tool: 'Bash', description: 'Run the tests', at: NOW } } });
    expect(bash.find((op) => op.kind === 'progress')?.activity).toEqual({
      type: 'action',
      action: 'Bash',
      parameter: 'Run the tests',
      ephemeral: true,
    });

    const questions = questionsFromEnrichment(enrichment('toolu_2', [{ question: 'Proceed?', options: [{ label: 'Yes' }] }]));
    const waiting = run({
      facts: { questions, activity: { activity: 'working', tool: 'Bash', description: 'Run the tests', at: NOW } },
      entry: { keys: ['q:toolu_2:0'] },
    });
    expect(waiting.some((op) => op.kind === 'progress' || op.kind === 'keepalive')).toBe(false);
  });

  it('rate-limits progress by signature and interval', () => {
    const activity = { activity: 'working' as const, tool: 'Bash', description: 'Run the tests', at: NOW };
    const same = run({ facts: { activity }, progress: { signature: 'Bash|Run the tests', postedAt: NOW - 120_000 } });
    expect(same.some((op) => op.kind === 'progress')).toBe(false);
    const tooSoon = run({ facts: { activity }, progress: { signature: 'Bash|Other', postedAt: NOW - 30_000 } });
    expect(tooSoon.some((op) => op.kind === 'progress')).toBe(false);
    const due = run({ facts: { activity }, progress: { signature: 'Bash|Other', postedAt: NOW - 60_000 } });
    expect(due.some((op) => op.kind === 'progress')).toBe(true);
  });

  it('posts the terminal response last after a merge the mirror saw coming, and only then', () => {
    const merged = run({ facts: { derived: derived('merged', { merged: true }) }, entry: { lastState: 'in-review' } });
    expect(merged.map((op) => op.kind)).toEqual(['pr', 'terminal']);
    expect(merged[0]).toEqual({ kind: 'pr', key: `pr:${PR_URL}`, url: { label: 'Pull request #7', url: PR_URL } });
    expect(merged.at(-1)).toEqual({ kind: 'terminal', activity: { type: 'response', body: `Merged [#7](${PR_URL}). ENG-42 is done.` } });

    const unseen = run({ facts: { derived: derived('merged', { merged: true }) }, entry: { lastState: null, keys: [`pr:${PR_URL}`] } });
    expect(unseen).toEqual([{ kind: 'state', state: 'merged', activity: null }]);

    const live = run({ facts: { derived: derived('merged', { merged: true }), mergeCompleted: true }, entry: { lastState: null, keys: [`pr:${PR_URL}`] } });
    expect(live.map((op) => op.kind)).toEqual(['terminal']);
    const liveAfterMerged = run({ facts: { derived: null, mergeCompleted: true }, entry: { lastState: 'merged' } });
    expect(liveAfterMerged).toEqual([{ kind: 'terminal', activity: { type: 'response', body: 'Merged. ENG-42 is done.' } }]);

    const closed = run({ facts: { derived: derived('closed') }, entry: { lastState: 'working' } });
    expect(closed).toEqual([
      { kind: 'terminal', activity: { type: 'response', body: 'ENG-42 was closed without a merge. Overdeck will not post more updates here.' } },
    ]);
    const closedMerged = run({ facts: { derived: derived('closed', { merged: true }) }, entry: { lastState: 'ready', keys: [`pr:${PR_URL}`] } });
    expect(closedMerged.at(-1)?.activity).toEqual({ type: 'response', body: `Merged [#7](${PR_URL}). ENG-42 is done.` });

    expect(run({ facts: { derived: derived('merged') }, entry: { keys: ['terminal'], lastState: 'working' } })).toEqual([]);
  });

  it('names a GitLab merge request with !', () => {
    const url = 'https://gitlab.com/acme/web/-/merge_requests/7';
    const ops = run({ facts: { derived: derived('in-review', { url }) }, entry: { lastState: 'working' } });
    expect(ops[0]).toEqual({ kind: 'pr', key: `pr:${url}`, url: { label: 'Merge request !7', url } });
    expect(ops[1]).toEqual({ kind: 'state', state: 'in-review', activity: { type: 'thought', body: `ENG-42 is in review: [!7](${url}).` } });
  });

  it('never emits an op whose key is marked, an unchanged plan, or derived ops without derived state', () => {
    const plan: LinearPlanStep[] = [{ content: 'Write the client', status: 'completed' }];
    const questions = questionsFromEnrichment(enrichment('toolu_3', [{ question: 'Proceed?', options: [{ label: 'Yes' }] }]));
    const marked = withKey(withKey(entry({ planHash: planHash(plan), lastState: 'in-review' }), `pr:${PR_URL}`), 'q:toolu_3:0');
    const ops = mirrorLinear({
      facts: facts({ derived: derived('in-review', {}), plan, questions }),
      entry: marked,
      progress: NO_PROGRESS,
      planDisabled: false,
      now: NOW,
    });
    expect(ops).toEqual([]);

    const changed = run({ facts: { plan: [{ content: 'Write the client', status: 'inProgress' }] }, entry: { planHash: planHash(plan) } });
    expect(changed.map((op) => op.kind)).toEqual(['plan']);
    expect(run({ facts: { plan: [{ content: 'x', status: 'pending' }] }, planDisabled: true })).toEqual([]);

    const errors = run({
      facts: { errors: [{ key: 'edge:merge.failed:2026-12-14T11:00:00.000Z', at: '2026-12-14T11:00:00.000Z', kind: 'merge.failed' }] },
      entry: { keys: ['edge:merge.failed:2026-12-14T11:00:00.000Z'] },
    });
    expect(errors).toEqual([]);

    expect(run({ facts: { derived: null } })).toEqual([]);
  });

  it('posts state thoughts, errors, and a keepalive only when nothing else was posted', () => {
    const working = run({ facts: { derived: derived('working') }, entry: { lastState: 'planned' } });
    expect(working).toEqual([{ kind: 'state', state: 'working', activity: { type: 'thought', body: 'Working on ENG-42.', ephemeral: true } }]);
    expect(run({ facts: { derived: derived('changes-requested') }, entry: { lastState: 'in-review' } }).at(-1)).toMatchObject({ kind: 'state', activity: { type: 'thought', ephemeral: true } });

    const quiet = run({ facts: { derived: derived('working') }, entry: { lastState: 'working', lastPostAt: NOW - 20 * 60_000 } });
    expect(quiet).toEqual([{ kind: 'keepalive', activity: { type: 'thought', body: 'Still working on ENG-42.', ephemeral: true } }]);
    expect(run({ facts: { derived: derived('working') }, entry: { lastState: 'working', lastPostAt: NOW - 19 * 60_000 } })).toEqual([]);
    expect(run({ facts: { derived: derived('planned') }, entry: { lastState: 'planned', lastPostAt: null } })).toEqual([]);

    const failed = run({
      facts: {
        derived: derived('working'),
        errors: [{ key: 'edge:planning.failed:t1', at: 't1', kind: 'planning.failed' }],
      },
      entry: { lastState: 'working', lastPostAt: NOW - 30 * 60_000 },
    });
    expect(failed).toEqual([
      { kind: 'error', key: 'edge:planning.failed:t1', activity: { type: 'error', body: 'Planning ENG-42 failed. Open the Overdeck dashboard on this machine to see why.' } },
    ]);
  });
});

// ── WI-5: the mirror service ──────────────────────────────────────────────────────────────────

interface ApiCall {
  readonly method: 'post' | 'update';
  readonly sessionId: string;
  readonly activity?: LinearActivity;
  readonly update?: LinearSessionUpdate;
  ok?: boolean;
}

class FakeLinearApi implements LinearAgentApi {
  readonly calls: ApiCall[] = [];
  readonly failures: Array<{ readonly match: (call: ApiCall) => boolean; readonly error: Error }> = [];
  onCall: ((call: ApiCall) => void) | null = null;

  async readPrompt(): Promise<null> {
    return null;
  }
  async postActivity(_installationId: string, sessionId: string, activity: LinearActivity): Promise<void> {
    this.record({ method: 'post', sessionId, activity });
  }

  async updateSession(_installationId: string, sessionId: string, update: LinearSessionUpdate): Promise<void> {
    this.record({ method: 'update', sessionId, update });
  }

  async issueDelegation(): Promise<null> {
    throw new Error('not used');
  }

  async suggestRepositories(): Promise<[]> {
    throw new Error('not used');
  }

  failOnce(match: (call: ApiCall) => boolean, error: Error): void {
    this.failures.push({ match, error });
  }

  posted(): ApiCall[] {
    return this.calls.filter((call) => call.ok === true);
  }

  bodies(type?: LinearActivity['type']): string[] {
    return this.posted()
      .filter((call) => call.activity !== undefined && (type === undefined || call.activity.type === type))
      .map((call) => (call.activity && 'body' in call.activity ? call.activity.body : `${call.activity?.type}`));
  }

  private record(call: ApiCall): void {
    this.onCall?.(call);
    const index = this.failures.findIndex((failure) => failure.match(call));
    if (index >= 0) {
      const [failure] = this.failures.splice(index, 1);
      this.calls.push({ ...call, ok: false });
      throw failure?.error;
    }
    this.calls.push({ ...call, ok: true });
  }
}

function fakeStore() {
  const subscribers = new Set<(event: StoredEvent) => void>();
  return {
    subscribe(fn: (event: StoredEvent) => void) {
      subscribers.add(fn);
      return () => {
        subscribers.delete(fn);
      };
    },
    emit(type: string, payload: unknown) {
      for (const fn of [...subscribers]) fn({ sequence: -1, type, timestamp: new Date().toISOString(), payload });
    },
  };
}

function sessionBase(sessionId: string, issueId: string) {
  return { sessionId, installationId: 'I1', issueId, teamKey: issueId.split('-')[0] ?? 'ENG', projectKey: 'myn', createdAt: Date.now() };
}

function pendingQuestion(agentId: string, issueId: string, toolUseId: string, questions: string[]) {
  return {
    agentId,
    issueId,
    pendingAskUserQuestion: {
      toolUseId,
      askedAt: new Date().toISOString(),
      questions: questions.map((question) => ({ question, multiSelect: false, options: [{ label: 'Yes' }, { label: 'No' }] })),
    },
  };
}

const PLAN_DOC = doc([item('a', 'completed', 2), item('b', 'in_progress', 1)]);

describe('linear mirror service (PAN-6148)', () => {
  let dir: string;
  let sessionsPath: string;
  let ledgerPath: string;
  let mirrors: LinearMirror[];

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(NOW);
    dir = await mkdtemp(join(tmpdir(), 'pan-6148-mirror-svc-'));
    sessionsPath = join(dir, 'integrations', 'linear-sessions.json');
    ledgerPath = join(dir, 'integrations', 'linear-mirror.json');
    mirrors = [];
  });
  afterEach(async () => {
    for (const mirror of mirrors) mirror.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  function setup(options: {
    sessions?: Pick<LinearSessionStore, 'activeSessions' | 'activeForIssue' | 'runOf' | 'stopRun'>;
    api?: FakeLinearApi;
    enabled?: () => boolean;
    derived?: Map<string, DerivedIssueState>;
    plan?: () => LinearPlanStep[] | null;
    ledgerAt?: string;
    showsQuestions?: () => boolean;
  } = {}) {
    const store = fakeStore();
    const api = options.api ?? new FakeLinearApi();
    const derivedMap = options.derived ?? new Map<string, DerivedIssueState>();
    let planReads = 0;
    const lines: string[] = [];
    const sessions = options.sessions ?? new LinearSessionStore(() => sessionsPath);
    const mirror = startLinearMirror({
      sessions,
      tokens: {} as IntegrationTokens,
      store,
      api: () => api,
      ledger: new LinearMirrorLedger(() => options.ledgerAt ?? ledgerPath),
      enabled: async () => (options.enabled ? options.enabled() : true),
      showsQuestions: options.showsQuestions ?? (() => true),
      derivedState: (issueId) => derivedMap.get(issueId) ?? null,
      readPlan: () => {
        planReads += 1;
        return options.plan ? options.plan() : null;
      },
      log: (line) => lines.push(line),
    });
    mirrors.push(mirror);
    /** Advances the clock, then waits for every queued reconcile to finish. */
    async function advance(ms: number): Promise<void> {
      await vi.advanceTimersByTimeAsync(ms);
      await mirror.reconcileNow('ZZZ-0');
    }
    return { store, api, derived: derivedMap, mirror, advance, planReads: () => planReads, lines };
  }

  it('shows nothing of a question for 4 hours unless the setting is on, also in a run of the owner (PAN-8481)', async () => {
    const sessions = new LinearSessionStore(() => sessionsPath);
    await sessions.startInRun(sessionBase('S1', 'ENG-42'), Date.now(), true);
    let shows = false;
    const h = setup({ sessions, showsQuestions: () => shows });
    h.store.emit('agent.enrichment_changed', pendingQuestion('agent-eng-42', 'ENG-42', 'toolu_1', ['Use Postgres?']));
    await h.advance(EVENT_DEBOUNCE_MS);
    vi.setSystemTime(NOW + QUESTION_OVERDUE_MS - 60_000);
    await h.mirror.reconcileNow();
    expect(h.api.posted()).toEqual([]);
    vi.setSystemTime(NOW + QUESTION_OVERDUE_MS);
    await h.mirror.reconcileNow();
    await h.mirror.reconcileNow();
    expect(h.api.posted().map(({ activity }) => activity)).toEqual([{ type: 'thought', body: WAITS_FOR_OPERATOR }]);
    shows = true;
    await h.mirror.reconcileNow();
    expect(h.api.posted().at(-1)?.activity).toMatchObject({ type: 'elicitation', body: `Use Postgres?\n\n${ANSWER_HINT}` });
  });

  it('linearUpdates applies the configured behavior', async () => {
    const sessions = new LinearSessionStore(() => sessionsPath);
    await sessions.startInRun(sessionBase('S1', 'ENG-42'), Date.now(), true);
    let steps: LinearPlanStep[] | null = null;
    const h = setup({ sessions, plan: () => steps });

    // A single-choice question posts one elicitation within the debounce window.
    h.store.emit('agent.enrichment_changed', pendingQuestion('agent-eng-42', 'ENG-42', 'toolu_1', ['Use Postgres?']));
    await h.advance(EVENT_DEBOUNCE_MS);
    const asked = h.api.posted().filter((call) => call.activity?.type === 'elicitation');
    expect(asked).toHaveLength(1);
    expect(asked[0]?.sessionId).toBe('S1');
    const options = asked[0]?.activity?.type === 'elicitation' ? asked[0].activity.options : undefined;
    expect(options?.map((option) => option.value)).toEqual(['Yes', 'No']);
    expect(options?.map((option) => option.label)).toEqual(['Yes', 'No']);
    // The question is answered.
    h.store.emit('agent.enrichment_changed', { agentId: 'agent-eng-42', issueId: 'ENG-42' });

    // In review with PR #7: the link and the thought, once each.
    h.derived.set('ENG-42', derived('in-review', {}));
    h.store.emit('issue_state.changed', { issueState: h.derived.get('ENG-42') });
    await h.advance(EVENT_DEBOUNCE_MS);
    await h.advance(TICK_MS);
    await h.advance(TICK_MS);
    const links = h.api.posted().filter((call) => call.update?.addedExternalUrls !== undefined);
    expect(links.map((call) => call.update)).toEqual([{ addedExternalUrls: [{ label: 'Pull request #7', url: PR_URL }] }]);
    expect(h.api.bodies('thought').filter((body) => body === `ENG-42 is in review: [#7](${PR_URL}).`)).toHaveLength(1);

    // A changed plan is sent whole, once; an unchanged plan is not sent again.
    steps = planSteps(PLAN_DOC);
    await h.advance(TICK_MS);
    await h.advance(TICK_MS);
    const plans = h.api.posted().filter((call) => call.update?.plan !== undefined);
    expect(plans).toHaveLength(1);
    expect(plans[0]?.update?.plan?.map((step) => step.status)).toEqual(['completed', 'inProgress']);

    // Ten working events within one minute: at most one ephemeral action.
    const actionsBefore = h.api.posted().filter((call) => call.activity?.type === 'action').length;
    for (let index = 0; index < 10; index += 1) {
      h.store.emit('agent.activity_changed', { agentId: 'agent-eng-42', activity: 'working', currentTool: 'Bash', toolDescription: `Step ${index}` });
      await h.advance(5_000);
    }
    const actions = h.api.posted().filter((call) => call.activity?.type === 'action').slice(actionsBefore);
    expect(actions.length).toBe(1);
    expect(actions[0]?.activity).toMatchObject({ type: 'action', action: 'Bash', ephemeral: true });

    // Twenty quiet minutes while the issue is being worked on: exactly one ephemeral keepalive.
    h.store.emit('agent.activity_changed', { agentId: 'agent-eng-42', activity: 'idle' });
    h.derived.set('ENG-42', derived('working', {}));
    h.store.emit('issue_state.changed', { issueState: h.derived.get('ENG-42') });
    await h.advance(EVENT_DEBOUNCE_MS);
    expect(h.api.bodies('thought').filter((body) => body === 'Working on ENG-42.')).toHaveLength(1);
    const postsBefore = h.api.posted().length;
    await h.advance(21 * 60_000);
    const quiet = h.api.posted().slice(postsBefore);
    expect(quiet.map((call) => call.activity)).toEqual([{ type: 'thought', body: 'Still working on ENG-42.', ephemeral: true }]);

    // Pipeline errors: one error per occurrence, never repeated.
    h.store.emit('pipeline.journal', { issueId: 'ENG-42', entry: { type: 'merge.failed', at: new Date().toISOString(), issueId: 'ENG-42' } });
    h.store.emit('planning.failed', { issueId: 'ENG-42', error: 'boom', stage: 'auto-handoff' });
    h.store.emit('pipeline.journal', { issueId: 'ENG-42', entry: { type: 'verification.started', at: new Date().toISOString() } });
    await h.advance(EVENT_DEBOUNCE_MS);
    await h.advance(TICK_MS);
    expect(h.api.bodies('error')).toEqual([
      'Merging ENG-42 failed. Open the Overdeck dashboard on this machine to see why.',
      'Planning ENG-42 failed. Open the Overdeck dashboard on this machine to see why.',
    ]);

    // An issue without a session gets nothing.
    const callsBefore = h.api.calls.length;
    h.store.emit('agent.enrichment_changed', pendingQuestion('agent-ops-1', 'OPS-1', 'toolu_9', ['Anything?']));
    h.store.emit('issue_state.changed', { issueState: { issueId: 'OPS-1', state: 'working' } });
    await h.advance(EVENT_DEBOUNCE_MS);
    expect(h.api.calls.length).toBe(callsBefore);

    // Merged: one terminal response, then the run is stopped and nothing more is posted.
    h.derived.set('ENG-42', derived('merged', { merged: true }));
    h.store.emit('issue_state.changed', { issueState: h.derived.get('ENG-42') });
    await h.advance(EVENT_DEBOUNCE_MS);
    expect(h.api.posted().filter((call) => call.activity?.type === 'response').map((call) => call.activity)).toEqual([
      { type: 'response', body: `Merged [#7](${PR_URL}). ENG-42 is done.` },
    ]);
    await expect(sessions.runOf('ENG-42')).resolves.toMatchObject({ state: 'stopped' });
    const finalCalls = h.api.calls.length;
    h.store.emit('agent.enrichment_changed', pendingQuestion('agent-eng-42', 'ENG-42', 'toolu_2', ['Again?']));
    h.store.emit('pipeline.journal', { issueId: 'ENG-42', entry: { type: 'merge.completed', at: new Date().toISOString() } });
    await h.advance(EVENT_DEBOUNCE_MS);
    await h.advance(TICK_MS * 3);
    expect(h.api.calls.length).toBe(finalCalls);
  });

  it('linearUpdates preserves state on refusal or retry', async () => {
    const sessions = new LinearSessionStore(() => sessionsPath);
    await sessions.startInRun(sessionBase('S1', 'ENG-42'), Date.now(), true);
    let steps: LinearPlanStep[] | null = null;
    const api = new FakeLinearApi();
    const derivedMap = new Map<string, DerivedIssueState>();
    const h = setup({ sessions, api, derived: derivedMap, plan: () => steps });

    // A transient failure: the question is retried on the next tick and the next one follows it.
    api.failOnce((call) => call.activity?.type === 'elicitation', new LinearApiError('unavailable', 'Linear could not be reached'));
    const twoQuestions = pendingQuestion('agent-eng-42', 'ENG-42', 'toolu_1', ['First?', 'Second?']);
    h.store.emit('agent.enrichment_changed', twoQuestions);
    await h.advance(EVENT_DEBOUNCE_MS);
    expect(api.bodies('elicitation')).toEqual([]);
    await h.advance(TICK_MS);
    await h.advance(TICK_MS);
    expect(api.bodies('elicitation').map((body) => body.split('\n')[0])).toEqual(['First?', 'Second?']);

    // A refused plan is not retried; other ops continue.
    derivedMap.set('ENG-42', derived('in-review', {}));
    steps = planSteps(PLAN_DOC);
    api.failOnce((call) => call.update?.plan !== undefined, new LinearApiError('graphql', 'Linear rejected the request'));
    await h.advance(TICK_MS);
    steps = [{ content: 'Changed', status: 'inProgress' }];
    await h.advance(TICK_MS);
    expect(api.calls.filter((call) => call.update?.plan !== undefined)).toHaveLength(1);
    expect(api.posted().filter((call) => call.update?.addedExternalUrls !== undefined)).toHaveLength(1);
    expect(api.bodies('thought')).toContain(`ENG-42 is in review: [#7](${PR_URL}).`);

    // A restart: a new service and ledger on the same paths re-receive the same facts and post nothing new.
    h.mirror.stop();
    const restartedApi = new FakeLinearApi();
    const restarted = setup({ sessions: new LinearSessionStore(() => sessionsPath), api: restartedApi, derived: derivedMap, plan: () => steps });
    restarted.store.emit('agent.enrichment_changed', twoQuestions);
    restarted.store.emit('issue_state.changed', { issueState: derivedMap.get('ENG-42') });
    await restarted.advance(EVENT_DEBOUNCE_MS);
    await restarted.advance(TICK_MS);
    expect(restartedApi.posted().filter((call) => call.update?.plan === undefined)).toEqual([]);

    // The restarted service still saw the issue in review, so a merge ends it once; another restart posts nothing.
    derivedMap.set('ENG-42', derived('merged', { merged: true }));
    await restarted.advance(TICK_MS);
    expect(restartedApi.bodies('response')).toEqual([`Merged [#7](${PR_URL}). ENG-42 is done.`]);
    restarted.mirror.stop();
    const again = setup({ sessions: new LinearSessionStore(() => sessionsPath), derived: derivedMap });
    again.store.emit('issue_state.changed', { issueState: derivedMap.get('ENG-42') });
    await again.advance(EVENT_DEBOUNCE_MS);
    await again.advance(TICK_MS);
    expect(again.api.calls).toEqual([]);

    // The target session changes between ops: the remaining ops are not posted to the old session.
    await sessions.startInRun(sessionBase('S6', 'ENG-60'), Date.now(), true);
    let switched = false;
    const switching: Pick<LinearSessionStore, 'activeSessions' | 'activeForIssue' | 'runOf' | 'stopRun'> = {
      activeSessions: () => sessions.activeSessions(),
      runOf: (issueId) => sessions.runOf(issueId),
      stopRun: (issueId, runId, at) => sessions.stopRun(issueId, runId, at),
      async activeForIssue(issueId) {
        const record = await sessions.activeForIssue(issueId);
        return record !== null && switched ? { ...record, sessionId: 'S6-new' } : record;
      },
    };
    const switchApi = new FakeLinearApi();
    switchApi.onCall = () => {
      switched = true;
    };
    derivedMap.set('ENG-60', derived('in-review', { url: 'https://github.com/acme/web/pull/60' }));
    const sw = setup({ sessions: switching, api: switchApi, derived: derivedMap });
    sw.store.emit('issue_state.changed', { issueState: { ...derivedMap.get('ENG-60'), issueId: 'ENG-60' } });
    await sw.advance(EVENT_DEBOUNCE_MS);
    expect(switchApi.calls.map((call) => call.sessionId)).toEqual(['S6']);
    expect(switchApi.calls[0]?.update?.addedExternalUrls).toBeDefined();
    sw.mirror.stop();

    // A session that starts on an issue already merged gets no terminal response; its run stays active.
    await sessions.startInRun(sessionBase('S7', 'ENG-70'), Date.now(), true);
    derivedMap.set('ENG-70', derived('merged', { url: 'https://github.com/acme/web/pull/70', merged: true }));
    const late = setup({ sessions, derived: derivedMap });
    await late.advance(TICK_MS);
    await late.advance(TICK_MS);
    expect(late.api.bodies('response')).toEqual([]);
    await expect(sessions.runOf('ENG-70')).resolves.toMatchObject({ state: 'active' });

    // Activity events never read the plan; only the next tick does.
    const reads = late.planReads();
    for (let index = 0; index < 10; index += 1) {
      late.store.emit('agent.activity_changed', { agentId: 'agent-eng-70', activity: 'working', currentTool: 'Bash', toolDescription: `Step ${index}` });
    }
    await vi.advanceTimersByTimeAsync(EVENT_DEBOUNCE_MS * 2);
    expect(late.planReads()).toBe(reads);
    late.mirror.stop();

    // The control: with delegation off nothing is posted and the ledger file is not created.
    await sessions.startInRun(sessionBase('S9', 'ENG-90'), Date.now(), true);
    const offDerived = new Map<string, DerivedIssueState>([['ENG-90', derived('in-review', {})]]);
    const off = setup({ sessions, derived: offDerived, enabled: () => false, ledgerAt: join(dir, 'off', 'linear-mirror.json') });
    off.store.emit('agent.enrichment_changed', pendingQuestion('agent-eng-90', 'ENG-90', 'toolu_1', ['Proceed?']));
    off.store.emit('issue_state.changed', { issueState: { ...offDerived.get('ENG-90'), issueId: 'ENG-90' } });
    await off.advance(EVENT_DEBOUNCE_MS);
    await off.advance(TICK_MS);
    expect(off.api.calls).toEqual([]);
    await expect(stat(join(dir, 'off', 'linear-mirror.json'))).rejects.toThrow();
  });

  it('keeps a question while Linear cannot be reached, however long, and asks once per tick (PAN-7396)', async () => {
    const sessions = new LinearSessionStore(() => sessionsPath);
    await sessions.startInRun(sessionBase('S1', 'ENG-42'), Date.now(), true);
    const h = setup({ sessions });
    const offline = new LinearApiError('unavailable', 'Linear could not be reached', { cause: new NetworkPausedError('api.linear.app', 'offline', 0) });
    for (let tick = 0; tick < 20; tick += 1) h.api.failOnce(() => true, offline);
    h.store.emit('agent.enrichment_changed', pendingQuestion('agent-eng-42', 'ENG-42', 'toolu_1', ['First?', 'Second?']));
    await h.advance(EVENT_DEBOUNCE_MS);
    for (let tick = 0; tick < 19; tick += 1) await h.advance(TICK_MS);
    expect(h.api.calls).toHaveLength(20);
    expect(h.lines).toEqual(['[linear-mirror] S1 question waiting']);
    await h.advance(TICK_MS);
    expect(h.api.bodies('elicitation').map((body) => body.split('\n')[0])).toEqual(['First?', 'Second?']);
  });
});
