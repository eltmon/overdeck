/**
 * PAN-6523: GitHub slice. Drives the real delegateGitHub entry point (D-2/D-13:
 * real IntegrationLedgerStore and GitHubDelegationStore on a temp path, fake
 * only process/network boundaries). See docs/PIPELINE-GATES.md, "Software
 * factory pilot (PAN-6523)".
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  delegateGitHub,
  GitHubDelegationRuntime,
  idle,
  type GitHubDelegationDeps,
  type GitHubDelivery,
} from '../../../src/dashboard/server/services/factory-github.js';
import { GitHubDelegationStore } from '../../../src/dashboard/server/services/github-delegations.js';
import { IntegrationLedgerStore } from '../../../src/dashboard/server/services/integration-ledger.js';
import { OPEN_GATE } from '../../helpers/passed.js';
import { redactionSentinel, type PilotSlice, type SliceCheck, type SliceOutcome } from '../factory-pilot.js';

const SENTINEL = redactionSentinel();
const REPO = 'overdeck-pilot/factory';
const ISSUE_URL = `https://github.com/${REPO}/issues/1`;
const ALICE = { id: 501, login: 'alice', type: 'User' };

type Body = Record<string, unknown>;

function issueBody(top: Body = {}, issue: Body = {}): Body {
  return {
    action: 'created',
    installation: { id: 9001 },
    repository: { full_name: REPO, private: false },
    sender: ALICE,
    issue: { id: 7001, number: 1, state: 'open', html_url: ISSUE_URL, user: ALICE, body: `synthetic ${SENTINEL}`, ...issue },
    ...top,
  };
}

function mentionBody(commentId: number, verified: boolean): { delivery: GitHubDelivery; body: Body } {
  const comment = { id: commentId, user: ALICE, body: `@overdeck-agent please start ${SENTINEL}`, created_at: '2026-12-15T12:00:00Z' };
  const body = issueBody({ comment });
  return { delivery: { event: 'issue_comment', body: JSON.stringify(body), payload: body as GitHubDelivery['payload'], verified }, body };
}

/** D-7: a deterministic, counter-based UUID-v4-shaped id; never crypto randomness in a fixture. */
function deterministicIds(): () => string {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String((n += 1)).padStart(12, '0')}`;
}

interface Counters {
  launches: number;
  ledgerWrites: number;
  storeUpdates: number;
  messages: number;
}

function zeroCounters(): Counters {
  return { launches: 0, ledgerWrites: 0, storeUpdates: 0, messages: 0 };
}

function fakeDeps(
  home: string,
  counters: Counters,
  repositories: readonly string[],
  runtime: GitHubDelegationRuntime,
  now: number,
  ledgerRef: { current: IntegrationLedgerStore },
): GitHubDelegationDeps {
  const ledger = new IntegrationLedgerStore(() => join(home, 'ledger.json'));
  ledgerRef.current = ledger;
  const store = new GitHubDelegationStore(() => join(home, 'delegations.json'));
  return {
    config: async () => ({ repositories, assignee: null }),
    botLogin: async () => 'overdeck-agent[bot]',
    appId: () => '77',
    installationOf: async () => '9001',
    permissionOf: async () => 'write',
    gate: OPEN_GATE,
    owner: async () => ({ id: null, name: null }),
    readComment: async () => null,
    readIssue: async () => null,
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
      openCheck: (check) => store.openCheck(check),
      closeCheck: (id) => store.closeCheck(id),
    }),
    reactions: { seen: () => undefined, startsWhen: () => undefined, startFailed: () => undefined },
    projects: {
      repos: () => [{ owner: REPO.split('/')[0]!, repo: REPO.split('/')[1]!, prefix: 'PILOT' }],
      trackerOf: () => 'github',
      repoOf: () => ({ owner: REPO.split('/')[0]!, repo: REPO.split('/')[1]!, number: 1 }),
      projectOf: () => ({ projectKey: 'pilot', projectPath: '/pilot' }),
      missingHome: () => null,
      hasJiraProject: () => false,
    },
    workAgentAction: async () => 'start',
    runningAgent: async () => 'agent-pilot-github',
    pendingQuestions: async () => [],
    answerQuestion: async () => ({ body: {} }),
    messageAgent: async () => {
      counters.messages += 1;
      return { delivered: true, queuedToMail: false };
    },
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

async function enabledChecks(home: string, now: number): Promise<{ checks: SliceCheck[]; counters: Counters }> {
  const counters = zeroCounters();
  const runtime = new GitHubDelegationRuntime();
  const ledgerRef: { current: IntegrationLedgerStore } = { current: null as unknown as IntegrationLedgerStore };
  const deps = fakeDeps(home, counters, [REPO], runtime, now, ledgerRef);
  let nextCommentId = 1;

  const { delivery: first } = mentionBody(nextCommentId, true);
  const firstReceipt = await delegateGitHub(first, deps);
  await idle(runtime);
  const afterFirst = { ...counters };
  const auditAfterFirst = (await ledgerRef.current.snapshot()).ledger.audit;
  const mentionStartsOnce: SliceCheck =
    firstReceipt.kind === 'done' && afterFirst.launches === 1 && afterFirst.messages === 1
      ? { name: 'mention-starts-once', status: 'pass' }
      : { name: 'mention-starts-once', status: 'fail', detail: firstReceipt.kind };

  const secondReceipt = await delegateGitHub(first, deps);
  await idle(runtime);
  const afterSecond = { ...counters };
  const auditAfterSecond = (await ledgerRef.current.snapshot()).ledger.audit;
  const sameSideEffects =
    afterSecond.launches === afterFirst.launches && afterSecond.storeUpdates === afterFirst.storeUpdates && afterSecond.messages === afterFirst.messages;
  const auditKeptEveryEntry =
    auditAfterSecond.length === auditAfterFirst.length + 1 &&
    auditAfterFirst.every((entry, index) => JSON.stringify(entry) === JSON.stringify(auditAfterSecond[index]));
  const redeliveryIsDuplicate: SliceCheck =
    secondReceipt.kind === 'duplicate' && sameSideEffects && auditKeptEveryEntry
      ? { name: 'redelivery-is-duplicate', status: 'pass' }
      : { name: 'redelivery-is-duplicate', status: 'fail', detail: secondReceipt.kind };

  nextCommentId += 1;
  const { delivery: unsigned } = mentionBody(nextCommentId, false);
  const unsignedReceipt = await delegateGitHub(unsigned, deps);
  const afterUnsigned = { ...counters };
  const unsignedIgnored: SliceCheck =
    unsignedReceipt.kind === 'ignored' &&
    unsignedReceipt.reason === 'unverified' &&
    afterUnsigned.launches === afterSecond.launches &&
    afterUnsigned.ledgerWrites === afterSecond.ledgerWrites &&
    afterUnsigned.storeUpdates === afterSecond.storeUpdates &&
    afterUnsigned.messages === afterSecond.messages
      ? { name: 'unsigned-ignored', status: 'pass' }
      : { name: 'unsigned-ignored', status: 'fail', detail: unsignedReceipt.kind };

  return { checks: [mentionStartsOnce, redeliveryIsDuplicate, unsignedIgnored], counters: afterUnsigned };
}

async function disabledChecks(home: string, now: number): Promise<{ checks: SliceCheck[]; counters: Counters }> {
  const counters = zeroCounters();
  const runtime = new GitHubDelegationRuntime();
  const ledgerRef: { current: IntegrationLedgerStore } = { current: null as unknown as IntegrationLedgerStore };
  const deps = fakeDeps(home, counters, [], runtime, now, ledgerRef);

  const { delivery } = mentionBody(1, true);
  const receipt = await delegateGitHub(delivery, deps);
  await idle(runtime);

  const noRepositoriesIgnored: SliceCheck =
    receipt.kind === 'ignored' && receipt.reason === 'not_enabled' && counters.ledgerWrites === 0 && counters.launches === 0
      ? { name: 'no-repositories-ignored', status: 'pass' }
      : { name: 'no-repositories-ignored', status: 'fail', detail: receipt.kind };

  return { checks: [noRepositoriesIgnored], counters };
}

export const githubSlice: PilotSlice = {
  name: 'github',
  async run(ctx: { now: number }): Promise<SliceOutcome> {
    const enabledHome = await mkdtemp(join(tmpdir(), 'factory-pilot-github-enabled-'));
    const disabledHome = await mkdtemp(join(tmpdir(), 'factory-pilot-github-disabled-'));
    try {
      const { checks: enabled, counters: enabledCounters } = await enabledChecks(enabledHome, ctx.now);
      const { checks: disabled, counters: disabledCounters } = await disabledChecks(disabledHome, ctx.now);
      assertNoSentinelLeak([...enabled, ...disabled]);
      return {
        slice: 'github',
        enabled,
        disabled,
        sideEffects: {
          launches: enabledCounters.launches + disabledCounters.launches,
          storeUpdates: enabledCounters.storeUpdates + disabledCounters.storeUpdates,
          ledgerWrites: enabledCounters.ledgerWrites + disabledCounters.ledgerWrites,
          messages: enabledCounters.messages + disabledCounters.messages,
        },
      };
    } finally {
      await rm(enabledHome, { recursive: true, force: true });
      await rm(disabledHome, { recursive: true, force: true });
    }
  },
};
