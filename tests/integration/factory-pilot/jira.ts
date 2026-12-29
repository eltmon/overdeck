/**
 * PAN-6523: Jira slice. Drives the real deliverJira (and, for the two
 * receipt-level checks, delegateJira directly) with fake process/network
 * boundaries and a real IntegrationLedgerStore + JiraDelegationStore on a
 * temp path (D-13). See docs/PIPELINE-GATES.md, "Software factory pilot
 * (PAN-6523)".
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';

import {
  delegateJira,
  deliverJira,
  JiraDelegationRuntime,
  type JiraDelegationDeps,
  type JiraDelegationTracker,
  type JiraDelivery,
  type JiraSite,
} from '../../../src/dashboard/server/services/factory-jira.js';
import { JiraDelegationStore } from '../../../src/dashboard/server/services/jira-delegations.js';
import { IntegrationLedgerStore } from '../../../src/dashboard/server/services/integration-ledger.js';
import { IssueNotFoundError } from '../../../src/lib/tracker/interface.js';
import type { JiraLabelChange } from '../../../src/lib/tracker/jira.js';
import type { JiraTriggerTarget } from '../../../src/lib/triggers/store.js';
import type { TriggerDeliveryResult } from '../../../src/lib/triggers/deliver.js';
import { OPEN_GATE } from '../../helpers/passed.js';
import { redactionSentinel, type PilotSlice, type SliceCheck, type SliceOutcome } from '../factory-pilot.js';

const SENTINEL = redactionSentinel();
const SITE = 'https://pilot.atlassian.net';
const ALLOWED_ACTOR = { id: 'acc-allowed', name: `Allowed Actor ${SENTINEL}` };
const DENIED_ACTOR = { id: 'acc-denied', name: `Denied Actor ${SENTINEL}` };

function target(): JiraTriggerTarget {
  return { kind: 'jira', projectKey: 'pilot', startLabel: 'overdeck', allowedActors: [ALLOWED_ACTOR] };
}

function fakeTracker(issueKey: string, labelChange: JiraLabelChange): JiraDelegationTracker {
  return {
    site: SITE,
    currentUser: () => Effect.succeed({ id: 'acc-overdeck', name: 'Overdeck' }),
    getDelegationIssue: (id) =>
      id === issueKey
        ? Effect.succeed({ key: issueKey, labels: [target().startLabel], labelChanges: [labelChange] })
        : Effect.fail(new IssueNotFoundError({ id, tracker: 'jira' })),
    getCommentDetail: (id) => Effect.fail(new IssueNotFoundError({ id, tracker: 'jira' })),
  };
}

function labelChange(actorId: string, actorName: string, now: number): JiraLabelChange {
  return { historyId: `history-${actorId}`, actorId, actorName, createdAt: new Date(now).toISOString(), added: [`synthetic-${SENTINEL}`, 'overdeck'] };
}

function labelDelivery(issue: string): Buffer {
  return Buffer.from(JSON.stringify({ v: 1, event: 'label', issue }));
}

/** D-7: a deterministic, counter-based id; never crypto randomness in a fixture. */
function deterministicIds(): () => string {
  let n = 0;
  return () => `pilot-jira-${(n += 1)}`;
}

interface Counters {
  launches: number;
  ledgerWrites: number;
  storeUpdates: number;
}

function zeroCounters(): Counters {
  return { launches: 0, ledgerWrites: 0, storeUpdates: 0 };
}

function fakeDeps(home: string, counters: Counters, runtime: JiraDelegationRuntime, now: number): JiraDelegationDeps {
  const ledger = new IntegrationLedgerStore(() => join(home, 'ledger.json'));
  const store = new JiraDelegationStore(() => join(home, 'delegations.json'));
  return {
    gate: OPEN_GATE,
    owner: async () => ({ id: null, name: null }),
    siteOf: async () => ({ status: 410, body: {} }),
    triggers: async () => [],
    ledger: () => ({
      apply: (result, applyNow) => {
        counters.ledgerWrites += 1;
        return ledger.apply(result, applyNow);
      },
      record: (request) => ledger.record(request),
      release: (key) => ledger.release(key),
    }),
    store: () => ({
      get: (key) => store.get(key),
      update: (key, change, updateNow) => {
        counters.storeUpdates += 1;
        return store.update(key, change, updateNow);
      },
    }),
    resolveProject: () => ({ projectKey: 'pilot', projectPath: '/pilot' }),
    issueLink: (issueId) => `https://dashboard.pilot/issues/${issueId}`,
    runningAgent: async () => null,
    pendingQuestions: async () => [],
    answerQuestion: async () => ({ body: {} }),
    messageAgent: async () => ({ delivered: true, queuedToMail: false }),
    workAgentAction: async () => 'start',
    launch: async () => {
      counters.launches += 1;
      return { completion: Promise.resolve() };
    },
    refresh: () => undefined,
    now: () => now,
    newId: deterministicIds(),
    log: () => undefined,
    runtime,
  };
}

function assertNoSentinelLeak(checks: readonly SliceCheck[]): void {
  for (const check of checks) {
    if (check.detail?.includes(SENTINEL)) throw new Error(`check "${check.name}" leaked the redaction sentinel in its detail`);
  }
}

function enabledSite(now: number): JiraSite {
  return { target: target(), prefix: 'PILOT', tracker: fakeTracker('PILOT-1', labelChange(ALLOWED_ACTOR.id, ALLOWED_ACTOR.name, now)) };
}

async function enabledChecks(home: string, checksHome: string, now: number): Promise<{ checks: SliceCheck[]; counters: Counters }> {
  const counters = zeroCounters();
  const runtime = new JiraDelegationRuntime();
  const deps = fakeDeps(home, counters, runtime, now);
  const siteOf = async (): Promise<JiraSite | TriggerDeliveryResult> => enabledSite(now);

  const first = await deliverJira(target(), labelDelivery('PILOT-1'), deps, siteOf);
  const labelStartsOnce: SliceCheck =
    first.status === 202 && counters.launches === 1
      ? { name: 'label-starts-once', status: 'pass' }
      : { name: 'label-starts-once', status: 'fail', detail: String(first.status) };

  const second = await deliverJira(target(), labelDelivery('PILOT-1'), deps, siteOf);
  const redeliveryIsDuplicate: SliceCheck =
    second.status === 200 && second.body['duplicate'] === true && counters.launches === 1
      ? { name: 'redelivery-is-duplicate', status: 'pass' }
      : { name: 'redelivery-is-duplicate', status: 'fail', detail: String(second.status) };

  // A fresh temp directory, ledger, store and runtime: the wrong-prefix and denied-actor receipts
  // never share state with the dedupe checks above or each other.
  const checksRuntime = new JiraDelegationRuntime();
  const checksCounters = zeroCounters();
  const checksDeps = fakeDeps(checksHome, checksCounters, checksRuntime, now);

  const wrongPrefixReceipt = await delegateJira(enabledSite(now), { event: 'label', issue: 'OTHER-5', comment: null }, checksDeps);
  const wrongPrefixUnproven: SliceCheck =
    wrongPrefixReceipt.kind === 'unproven' && wrongPrefixReceipt.reason === 'project_mismatch' && checksCounters.launches === 0
      ? { name: 'wrong-prefix-unproven', status: 'pass' }
      : { name: 'wrong-prefix-unproven', status: 'fail', detail: wrongPrefixReceipt.kind };

  const deniedSite: JiraSite = { target: target(), prefix: 'PILOT', tracker: fakeTracker('PILOT-2', labelChange(DENIED_ACTOR.id, DENIED_ACTOR.name, now)) };
  const deniedReceipt = await delegateJira(deniedSite, { event: 'label', issue: 'PILOT-2', comment: null }, checksDeps);
  const actorNotAllowedDashboard: SliceCheck =
    deniedReceipt.kind === 'failed' && deniedReceipt.outcome === 'not_allowed' && checksCounters.launches === 0
      ? { name: 'actor-not-allowed-dashboard', status: 'pass' }
      : { name: 'actor-not-allowed-dashboard', status: 'fail', detail: 'kind' in deniedReceipt ? deniedReceipt.kind : 'unknown' };

  return {
    checks: [labelStartsOnce, redeliveryIsDuplicate, wrongPrefixUnproven, actorNotAllowedDashboard],
    counters: { launches: counters.launches + checksCounters.launches, ledgerWrites: counters.ledgerWrites + checksCounters.ledgerWrites, storeUpdates: counters.storeUpdates + checksCounters.storeUpdates },
  };
}

async function disabledChecks(home: string, now: number): Promise<{ checks: SliceCheck[]; counters: Counters }> {
  const counters = zeroCounters();
  const runtime = new JiraDelegationRuntime();
  const deps = fakeDeps(home, counters, runtime, now);
  const notJiraSiteOf = async (): Promise<JiraSite | TriggerDeliveryResult> => ({ status: 410, body: { error: 'target gone' } });

  const result = await deliverJira(target(), labelDelivery('PILOT-1'), deps, notJiraSiteOf);

  const targetGone: SliceCheck =
    result.status === 410 && counters.launches === 0 && counters.ledgerWrites === 0
      ? { name: 'not-jira-target-gone', status: 'pass' }
      : { name: 'not-jira-target-gone', status: 'fail', detail: String(result.status) };

  return { checks: [targetGone], counters };
}

export const jiraSlice: PilotSlice = {
  name: 'jira',
  async run(ctx: { now: number }): Promise<SliceOutcome> {
    const enabledHome = await mkdtemp(join(tmpdir(), 'factory-pilot-jira-enabled-'));
    const checksHome = await mkdtemp(join(tmpdir(), 'factory-pilot-jira-checks-'));
    const disabledHome = await mkdtemp(join(tmpdir(), 'factory-pilot-jira-disabled-'));
    try {
      const { checks: enabled, counters: enabledCounters } = await enabledChecks(enabledHome, checksHome, ctx.now);
      const { checks: disabled, counters: disabledCounters } = await disabledChecks(disabledHome, ctx.now);
      assertNoSentinelLeak([...enabled, ...disabled]);
      return {
        slice: 'jira',
        enabled,
        disabled,
        sideEffects: {
          launches: enabledCounters.launches + disabledCounters.launches,
          storeUpdates: enabledCounters.storeUpdates + disabledCounters.storeUpdates,
          ledgerWrites: enabledCounters.ledgerWrites + disabledCounters.ledgerWrites,
        },
      };
    } finally {
      await rm(enabledHome, { recursive: true, force: true });
      await rm(checksHome, { recursive: true, force: true });
      await rm(disabledHome, { recursive: true, force: true });
    }
  },
};
