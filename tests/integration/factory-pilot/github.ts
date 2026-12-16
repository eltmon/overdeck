/**
 * PAN-6523: GitHub slice. Drives the real delegateGitHub entry point (D-2/D-13:
 * real IntegrationLedgerStore and GitHubDelegationStore on a temp path, fake
 * only process/network boundaries). See docs/PIPELINE-GATES.md, "Software
 * factory pilot (PAN-6523)".
 */
import { randomUUID } from 'node:crypto';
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

let commentId = 0;
function mentionBody(verified: boolean): { delivery: GitHubDelivery; body: Body } {
  commentId += 1;
  const comment = { id: commentId, user: ALICE, body: `@overdeck-agent please start ${SENTINEL}`, created_at: '2026-12-15T12:00:00Z' };
  const body = issueBody({ comment });
  return { delivery: { event: 'issue_comment', body: JSON.stringify(body), payload: body as GitHubDelivery['payload'], verified }, body };
}

interface Counters {
  launches: number;
  ledgerWrites: number;
  storeUpdates: number;
}

function fakeDeps(
  home: string,
  counters: Counters,
  repositories: readonly string[],
  runtime: GitHubDelegationRuntime,
  now: number,
): GitHubDelegationDeps {
  const ledger = new IntegrationLedgerStore(() => join(home, 'ledger.json'));
  const store = new GitHubDelegationStore(() => join(home, 'delegations.json'));
  return {
    config: async () => ({ repositories, assignee: null }),
    botLogin: async () => 'overdeck-agent[bot]',
    appId: () => '77',
    installationOf: async () => '9001',
    permissionOf: async () => 'write',
    ledger: () => ({
      apply: (result, now) => {
        counters.ledgerWrites += 1;
        return ledger.apply(result, now);
      },
      record: (request) => ledger.record(request),
      release: (key) => ledger.release(key),
    }),
    store: () => ({
      get: (key) => store.get(key),
      update: (key, change, now) => {
        counters.storeUpdates += 1;
        return store.update(key, change, now);
      },
    }),
    projects: {
      repos: () => [{ owner: REPO.split('/')[0]!, repo: REPO.split('/')[1]!, prefix: 'PILOT' }],
      trackerOf: () => 'github',
      repoOf: () => ({ owner: REPO.split('/')[0]!, repo: REPO.split('/')[1]!, number: 1 }),
      projectOf: () => ({ projectKey: 'pilot', projectPath: '/pilot' }),
      hasJiraProject: () => false,
    },
    workAgentAction: async () => 'start',
    runningAgent: async () => null,
    pendingQuestions: async () => [],
    answerQuestion: async () => ({ body: {} }),
    messageAgent: async () => ({ delivered: true, queuedToMail: false }),
    launch: async () => {
      counters.launches += 1;
      return { completion: Promise.resolve() };
    },
    refresh: () => undefined,
    now: () => now,
    newId: randomUUID,
    log: () => undefined,
    runtime,
  };
}

function assertNoSentinelLeak(checks: readonly SliceCheck[]): void {
  for (const check of checks) {
    if (check.detail?.includes(SENTINEL)) throw new Error(`check "${check.name}" leaked the redaction sentinel in its detail`);
  }
}

async function enabledChecks(home: string, now: number): Promise<{ checks: SliceCheck[]; launches: number }> {
  const counters: Counters = { launches: 0, ledgerWrites: 0, storeUpdates: 0 };
  const runtime = new GitHubDelegationRuntime();
  const deps = fakeDeps(home, counters, [REPO], runtime, now);

  const { delivery: first } = mentionBody(true);
  const firstReceipt = await delegateGitHub(first, deps);
  await idle(runtime);
  const mentionStartsOnce: SliceCheck =
    firstReceipt.kind === 'done' && counters.launches === 1
      ? { name: 'mention-starts-once', status: 'pass' }
      : { name: 'mention-starts-once', status: 'fail', detail: firstReceipt.kind };

  const secondReceipt = await delegateGitHub(first, deps);
  await idle(runtime);
  const redeliveryIsDuplicate: SliceCheck =
    secondReceipt.kind === 'duplicate' && counters.launches === 1
      ? { name: 'redelivery-is-duplicate', status: 'pass' }
      : { name: 'redelivery-is-duplicate', status: 'fail', detail: secondReceipt.kind };

  const { delivery: unsigned } = mentionBody(false);
  const unsignedReceipt = await delegateGitHub(unsigned, deps);
  const unsignedIgnored: SliceCheck =
    unsignedReceipt.kind === 'ignored' && unsignedReceipt.reason === 'unverified'
      ? { name: 'unsigned-ignored', status: 'pass' }
      : { name: 'unsigned-ignored', status: 'fail', detail: unsignedReceipt.kind };

  return { checks: [mentionStartsOnce, redeliveryIsDuplicate, unsignedIgnored], launches: counters.launches };
}

async function disabledChecks(home: string, now: number): Promise<SliceCheck[]> {
  const counters: Counters = { launches: 0, ledgerWrites: 0, storeUpdates: 0 };
  const runtime = new GitHubDelegationRuntime();
  const deps = fakeDeps(home, counters, [], runtime, now);

  const { delivery } = mentionBody(true);
  const receipt = await delegateGitHub(delivery, deps);
  await idle(runtime);

  const noRepositoriesIgnored: SliceCheck =
    receipt.kind === 'ignored' && receipt.reason === 'not_enabled' && counters.ledgerWrites === 0 && counters.launches === 0
      ? { name: 'no-repositories-ignored', status: 'pass' }
      : { name: 'no-repositories-ignored', status: 'fail', detail: receipt.kind };

  return [noRepositoriesIgnored];
}

export const githubSlice: PilotSlice = {
  name: 'github',
  async run(ctx: { now: number }): Promise<SliceOutcome> {
    const enabledHome = await mkdtemp(join(tmpdir(), 'factory-pilot-github-enabled-'));
    const disabledHome = await mkdtemp(join(tmpdir(), 'factory-pilot-github-disabled-'));
    try {
      const { checks: enabled, launches } = await enabledChecks(enabledHome, ctx.now);
      const disabled = await disabledChecks(disabledHome, ctx.now);
      assertNoSentinelLeak([...enabled, ...disabled]);
      return { slice: 'github', enabled, disabled, sideEffects: { launches } };
    } finally {
      await rm(enabledHome, { recursive: true, force: true });
      await rm(disabledHome, { recursive: true, force: true });
    }
  },
};
