/**
 * The Linear Agent Session mirror (PAN-6148 WI-5, FR-1 to FR-7).
 *
 * While Overdeck runs a Linear-delegated issue, this primary-dashboard service writes what Overdeck
 * knows about it into the issue's target session (`activeForIssue`): the pull request link, the
 * xBRIEF checklist as the session plan, each agent question, pipeline errors, a thought per pipeline
 * move, progress actions, a keepalive, and one terminal response.
 *
 * Reconcile, do not replay (D-2). The event-store subscription only refreshes in-memory caches and
 * schedules a debounced reconcile of the affected issue (`agent.activity_changed` never schedules:
 * it fires on every tool call). A timer reconciles every target session every 30 s; only those tick
 * passes read the plan and post progress or keepalives. A reconcile builds `MirrorFacts`, asks the
 * pure `mirrorLinear` (`factory-linearUpdates.ts`) for the ops the session still needs, and posts
 * them in order on one serial queue, marking each settled op in the mirror ledger
 * (`linear-mirror-ledger.ts`), so a missed event or a restart heals on the next tick.
 *
 * - The opt-in `integrations.linear.delegation` and a token client gate every write (D-15).
 * - Before each op the target session is re-read; when it changed, the pass stops (D-16).
 * - A transient failure keeps the op for the next tick, up to 20 tries; a permanent one gives it up
 *   at once, and a refused plan turns plan mirroring off for that session (D-6). Progress and
 *   keepalive failures are dropped.
 * - After the terminal response the mirror ends the Linear run with `stopRun`, so nothing more is
 *   written to it; a failed `stopRun` is retried on the next tick (D-11).
 *
 * Log lines carry ids and outcome codes only (NFR-3): `[linear-mirror] <sessionId> <op> <outcome>`.
 */
import { handledWithoutPerson } from '../../../lib/cloister/merge-refusal.js';
import type { DerivedIssueState } from '@overdeck/contracts';

import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { showsQuestionsInSharedPlaces } from '../../../lib/integrations/outgoing-settings.js';
import { getEventStore, type EventStore, type StoredEvent } from '../event-store.js';
import { isTransient } from './factory-linearStart.js';
import { gaveNoAnswer } from './linear-command-run.js';
import {
  type MirrorActivity,
  type MirrorError,
  type MirrorErrorKind,
  type MirrorFacts,
  type MirrorOp,
  type MirrorQuestion,
  mirrorLinear,
  type ProgressMemo,
  questionsFromEnrichment,
  readPlanSteps,
} from './factory-linearUpdates.js';
import type { IntegrationTokens } from './integration-tokens.js';
import { createLinearAgentApi, type LinearAgentApi, type LinearPlanStep } from './linear-agent-api.js';
import { emptyMirrorEntry, LinearMirrorLedger, type MirrorEntry, withKey } from './linear-mirror-ledger.js';
import type { LinearSessionRecord, LinearSessionStore } from './linear-sessions.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { hostOf, isHostResting } from '../../../lib/network/outbound.js';
import { LINEAR_GRAPHQL_URL } from '../../../lib/tracker/linear-client.js';

export const TICK_MS = 30_000;
export const EVENT_DEBOUNCE_MS = 2_000;
export const MAX_ATTEMPTS = 20;
export const PENDING_ERROR_MAX_AGE_MS = 24 * 3_600_000;

export interface LinearMirrorDeps {
  readonly sessions: Pick<LinearSessionStore, 'activeSessions' | 'activeForIssue' | 'runOf' | 'stopRun'>;
  readonly tokens: IntegrationTokens | null;
  readonly store?: Pick<EventStore, 'subscribe'>;
  readonly api?: (tokens: IntegrationTokens) => LinearAgentApi;
  readonly ledger?: LinearMirrorLedger;
  readonly enabled?: () => Promise<boolean>;
  readonly derivedState?: (issueId: string) => DerivedIssueState | null;
  readonly readPlan?: (issueId: string) => LinearPlanStep[] | null;
  /** The owner wants questions in the session too (PAN-8481). Default: the setting. */
  readonly showsQuestions?: () => boolean;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface LinearMirror {
  /** Runs a tick pass now: one issue's target session, or every target session. */
  reconcileNow(issueId?: string): Promise<void>;
  stop(): void;
}

/** A work or planning agent of an issue: `agent-eng-42` / `planning-eng-42`. */
const AGENT_ID = /^(agent|planning)-([a-z]+-\d+)$/;
const ERROR_ENTRY_TYPES: ReadonlySet<string> = new Set<MirrorErrorKind>([
  'merge.failed',
  'review.stall-escalated',
  'conflict.repair-escalated',
  'merge.refusal-escalated',
  'verification.deferral-escalated',
]);
const ACTIVITIES: ReadonlySet<string> = new Set(['working', 'thinking', 'waiting', 'idle', 'stopped']);

interface PendingError extends MirrorError {
  readonly receivedAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function issueOfAgent(agentId: unknown): string | null {
  if (typeof agentId !== 'string') return null;
  const match = AGENT_ID.exec(agentId);
  return match?.[2] ? match[2].toUpperCase() : null;
}

function issueOfPayload(payload: Record<string, unknown>): string | null {
  return typeof payload['issueId'] === 'string' && payload['issueId'] !== '' ? payload['issueId'].toUpperCase() : null;
}

/** The ledger mark key of a keyed op, or its kind: the attempt counter's key. */
function opKey(op: MirrorOp): string {
  return 'key' in op ? op.key : op.kind;
}

export function startLinearMirror(deps: LinearMirrorDeps): LinearMirror {
  const store = deps.store ?? getEventStore();
  const ledger = deps.ledger ?? new LinearMirrorLedger();
  const enabled = deps.enabled ?? (async () => (await loadConfigNoMigration()).config.integrations.linear.delegation);
  const derivedState = deps.derivedState ?? ((issueId: string) => getSharedIssueService().getDerivedState(issueId));
  const readPlan = deps.readPlan ?? readPlanSteps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.log(line));
  const api = deps.tokens === null ? null : (deps.api ?? ((tokens) => createLinearAgentApi({ tokens })))(deps.tokens);

  const lastActivity = new Map<string, MirrorActivity>();
  const questionsByAgent = new Map<string, { readonly issueId: string; readonly questions: readonly MirrorQuestion[] }>();
  const pendingErrors = new Map<string, PendingError[]>();
  const mergeCompleted = new Set<string>();
  const progress = new Map<string, ProgressMemo>();
  const planDisabled = new Set<string>();
  const attempts = new Map<string, number>();
  const debounce = new Map<string, ReturnType<typeof setTimeout>>();
  let queue: Promise<void> = Promise.resolve();
  let stopped = false;
  /** Linear gave no answer to the last op. */
  let waiting = false;

  const note = (sessionId: string, kind: string, outcome: string): void => log(`[linear-mirror] ${sessionId} ${kind} ${outcome}`);

  function enqueue(pass: () => Promise<void>): Promise<void> {
    const run = queue.then(pass).catch(() => {
      log('[linear-mirror] - reconcile failed');
    });
    queue = run;
    return run;
  }

  function schedule(issueId: string): void {
    if (stopped || debounce.has(issueId)) return;
    debounce.set(
      issueId,
      setTimeout(() => {
        debounce.delete(issueId);
        void enqueue(() => reconcileIssue(issueId, false));
      }, EVENT_DEBOUNCE_MS),
    );
  }

  function addError(issueId: string, error: PendingError): void {
    const list = pendingErrors.get(issueId) ?? [];
    if (list.some((existing) => existing.key === error.key)) return;
    pendingErrors.set(issueId, [...list, error]);
  }

  function observe(event: StoredEvent): void {
    const payload = event.payload;
    if (!isRecord(payload)) return;
    switch (event.type) {
      case 'agent.activity_changed': {
        const issueId = issueOfAgent(payload['agentId']);
        const activity = payload['activity'];
        if (issueId === null || typeof activity !== 'string' || !ACTIVITIES.has(activity)) return;
        lastActivity.set(issueId, {
          activity: activity as MirrorActivity['activity'],
          tool: typeof payload['currentTool'] === 'string' && payload['currentTool'] !== '' ? payload['currentTool'] : null,
          description: typeof payload['toolDescription'] === 'string' ? payload['toolDescription'] : null,
          at: now(),
        });
        return;
      }
      case 'agent.enrichment_changed': {
        const agentId = payload['agentId'];
        if (typeof agentId !== 'string') return;
        const issueId = issueOfPayload(payload) ?? issueOfAgent(agentId);
        if (issueId === null) return;
        const questions = questionsFromEnrichment(payload as Parameters<typeof questionsFromEnrichment>[0]);
        if (questions.length === 0) questionsByAgent.delete(agentId);
        else questionsByAgent.set(agentId, { issueId, questions });
        schedule(issueId);
        return;
      }
      case 'pipeline.journal': {
        const issueId = issueOfPayload(payload);
        const entry = payload['entry'];
        if (issueId === null || !isRecord(entry) || typeof entry['type'] !== 'string' || typeof entry['at'] !== 'string') return;
        if (entry['type'] === 'merge.completed') mergeCompleted.add(issueId);
        else if (ERROR_ENTRY_TYPES.has(entry['type']) && !handledWithoutPerson(entry['type'], entry['data'] as Record<string, unknown> | undefined)) {
          addError(issueId, {
            key: `edge:${entry['type']}:${entry['at']}`,
            at: entry['at'],
            kind: entry['type'] as MirrorErrorKind,
            receivedAt: now(),
          });
        } else return;
        schedule(issueId);
        return;
      }
      case 'planning.failed': {
        const issueId = issueOfPayload(payload);
        if (issueId === null) return;
        addError(issueId, { key: `edge:planning.failed:${event.timestamp}`, at: event.timestamp, kind: 'planning.failed', receivedAt: now() });
        schedule(issueId);
        return;
      }
      case 'issue_state.changed': {
        const issueState = payload['issueState'];
        const issueId = isRecord(issueState) ? issueOfPayload(issueState) : null;
        if (issueId !== null) schedule(issueId);
        return;
      }
      default:
        return;
    }
  }

  const unsubscribe = store.subscribe((event) => {
    try {
      if (!stopped) observe(event);
    } catch {
      log('[linear-mirror] - event handling failed');
    }
  });

  function questionsOf(issueId: string): MirrorQuestion[] {
    const all: MirrorQuestion[] = [];
    for (const { issueId: owner, questions } of questionsByAgent.values()) {
      if (owner === issueId) all.push(...questions);
    }
    // Stable sort keeps each AskUserQuestion's question order within the same askedAt.
    return all.sort((a, b) => (a.askedAt < b.askedAt ? -1 : a.askedAt > b.askedAt ? 1 : 0));
  }

  async function finishRun(session: LinearSessionRecord): Promise<void> {
    if (session.runId === null) return;
    try {
      await deps.sessions.stopRun(session.issueId, session.runId, now());
      mergeCompleted.delete(session.issueId);
      pendingErrors.delete(session.issueId);
    } catch {
      note(session.sessionId, 'terminal', 'stop_run_failed');
    }
  }

  async function perform(linear: LinearAgentApi, session: LinearSessionRecord, op: MirrorOp): Promise<void> {
    switch (op.kind) {
      case 'pr':
        return linear.updateSession(session.installationId, session.sessionId, { addedExternalUrls: [op.url] });
      case 'plan':
        return linear.updateSession(session.installationId, session.sessionId, { plan: op.steps });
      case 'state':
        if (op.activity === null) return;
        return linear.postActivity(session.installationId, session.sessionId, op.activity);
      default:
        return linear.postActivity(session.installationId, session.sessionId, op.activity);
    }
  }

  /** The ledger change for a settled op: posted (`posted`) or given up. */
  function settle(op: MirrorOp, posted: boolean, at: number): (entry: MirrorEntry) => MirrorEntry {
    return (entry) => {
      const stamped = posted ? { ...entry, lastPostAt: at } : entry;
      switch (op.kind) {
        case 'pr':
        case 'question':
        case 'error':
          return withKey(stamped, op.key);
        case 'plan':
          return { ...entry, planHash: op.hash };
        case 'state':
          return { ...(op.activity === null ? entry : stamped), lastState: op.state };
        case 'terminal':
          return withKey(stamped, 'terminal');
        default:
          return stamped;
      }
    };
  }

  /** Returns false when the session's pass must stop here. */
  async function runOp(linear: LinearAgentApi, session: LinearSessionRecord, op: MirrorOp): Promise<boolean> {
    const target = await deps.sessions.activeForIssue(session.issueId);
    if (target?.sessionId !== session.sessionId) return false;
    const attemptKey = `${session.sessionId}|${opKey(op)}`;
    let posted = true;
    try {
      await perform(linear, session, op);
      waiting = false;
      attempts.delete(attemptKey);
      note(session.sessionId, op.kind, 'posted');
    } catch (error) {
      // PAN-7396: Linear gave no answer, so nothing was refused and no attempt counts. Every later op waits too.
      if (gaveNoAnswer(error)) {
        if (!waiting) note(session.sessionId, op.kind, 'waiting');
        waiting = true;
        return false;
      }
      if (op.kind === 'progress' || op.kind === 'keepalive') {
        note(session.sessionId, op.kind, isTransient(error) ? 'retry' : 'refused');
        return true;
      }
      if (isTransient(error)) {
        const tries = (attempts.get(attemptKey) ?? 0) + 1;
        if (tries < MAX_ATTEMPTS) {
          if (tries === 1) note(session.sessionId, op.kind, 'retry');
          attempts.set(attemptKey, tries);
          return false;
        }
        note(session.sessionId, op.kind, 'gave_up');
      } else {
        note(session.sessionId, op.kind, 'refused');
      }
      attempts.delete(attemptKey);
      posted = false;
      if (op.kind === 'plan') {
        planDisabled.add(session.sessionId);
        return true;
      }
    }

    if (op.kind === 'progress') {
      progress.set(session.sessionId, { signature: op.signature, postedAt: now() });
    }
    if (op.kind === 'error') {
      const list = pendingErrors.get(session.issueId);
      if (list) pendingErrors.set(session.issueId, list.filter((pending) => pending.key !== op.key));
    }
    try {
      await ledger.update(session.sessionId, now(), settle(op, posted, now()));
    } catch {
      note(session.sessionId, op.kind, 'ledger_failed');
      return false;
    }
    if (op.kind === 'terminal') await finishRun(session);
    return true;
  }

  async function reconcile(session: LinearSessionRecord, tick: boolean): Promise<void> {
    if (stopped || api === null || isHostResting(hostOf(LINEAR_GRAPHQL_URL))) return;
    let on = false;
    try {
      on = await enabled();
    } catch {
      on = false;
    }
    if (!on) return;
    const issueId = session.issueId;
    const entry = (await ledger.get(session.sessionId)) ?? emptyMirrorEntry(session.sessionId, now());
    if (entry.keys.includes('terminal')) {
      await finishRun(session);
      return;
    }
    const facts: MirrorFacts = {
      issueId,
      derived: derivedState(issueId),
      plan: tick ? readPlan(issueId) : null,
      questions: questionsOf(issueId),
      showQuestions: (deps.showsQuestions ?? showsQuestionsInSharedPlaces)() && (await deps.sessions.runOf(issueId))?.startedByOwner === true,
      errors: pendingErrors.get(issueId) ?? [],
      activity: lastActivity.get(issueId) ?? null,
      mergeCompleted: mergeCompleted.has(issueId),
    };
    let ops = mirrorLinear({
      facts,
      entry,
      progress: progress.get(session.sessionId) ?? { signature: null, postedAt: null },
      planDisabled: planDisabled.has(session.sessionId),
      now: now(),
    });
    // Progress and keepalive are clock-driven: only tick passes post them (D-2, D-7).
    if (!tick) ops = ops.filter((op) => op.kind !== 'progress' && op.kind !== 'keepalive');
    for (const op of ops) {
      if (stopped) return;
      if (!(await runOp(api, session, op))) return;
    }
  }

  async function reconcileIssue(issueId: string, tick: boolean): Promise<void> {
    const session = await deps.sessions.activeForIssue(issueId);
    if (session !== null) await reconcile(session, tick);
  }

  async function reconcileAll(): Promise<void> {
    const sessions = await deps.sessions.activeSessions();
    const targets = new Set(sessions.map((session) => session.issueId));
    for (const session of sessions) await reconcile(session, true);
    const cutoff = now() - PENDING_ERROR_MAX_AGE_MS;
    for (const issueId of [...lastActivity.keys()]) if (!targets.has(issueId)) lastActivity.delete(issueId);
    for (const issueId of [...mergeCompleted]) if (!targets.has(issueId)) mergeCompleted.delete(issueId);
    for (const [issueId, list] of [...pendingErrors]) {
      const kept = targets.has(issueId) ? list.filter((pending) => pending.receivedAt >= cutoff) : [];
      if (kept.length === 0) pendingErrors.delete(issueId);
      else pendingErrors.set(issueId, kept);
    }
  }

  const timer = setInterval(() => {
    if (!stopped) void enqueue(reconcileAll);
  }, TICK_MS);

  return {
    reconcileNow(issueId) {
      if (stopped) return Promise.resolve();
      return enqueue(() => (issueId === undefined ? reconcileAll() : reconcileIssue(issueId.toUpperCase(), true)));
    },
    stop() {
      if (stopped) return;
      stopped = true;
      unsubscribe();
      clearInterval(timer);
      for (const pending of debounce.values()) clearTimeout(pending);
      debounce.clear();
    },
  };
}
