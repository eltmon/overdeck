/**
 * PAN-6523: Linear slice. Decodes a synthetic Linear envelope with the real
 * decodeDelegation, applies it through a real IntegrationLedgerStore on a
 * temp path, and passes the resulting run effect to the real delegateLinear
 * with fake LinearStartDeps (D-13: fake only the Linear API and the
 * launcher; sessions is a real LinearSessionStore on a temp path). See
 * docs/PIPELINE-GATES.md, "Software factory pilot (PAN-6523)".
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decodeDelegation, type DelegationDecodeResult, type DelegationEffect, type DelegationInstall } from '@overdeck/contracts';

import { delegateLinear } from '../../../src/dashboard/server/services/factory-linearStart.js';
import type { IntegrationHandlerContext } from '../../../src/dashboard/server/services/integration-handlers.js';
import type { IntegrationTokens } from '../../../src/dashboard/server/services/integration-tokens.js';
import type { LinearActivity, LinearAgentApi, RepositorySuggestion } from '../../../src/dashboard/server/services/linear-agent-api.js';
import { LinearSessionStore } from '../../../src/dashboard/server/services/linear-sessions.js';
import { IntegrationLedgerStore } from '../../../src/dashboard/server/services/integration-ledger.js';
import { PASSED_OWNER } from '../../helpers/passed.js';
import { redactionSentinel, type PilotSlice, type SliceCheck, type SliceOutcome } from '../factory-pilot.js';

const SENTINEL = redactionSentinel();
const ORG_ID = 'org-pilot';
const SESSION_ID = 'session-pilot-1';
const ACTOR_ID = 'actor-pilot';
const ISSUE_ID = 'PILOT-42';

/** D-7: a deterministic, counter-based UUID-v4-shaped id; never crypto randomness in a fixture. */
function deterministicIds(): () => string {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String((n += 1)).padStart(12, '0')}`;
}

class FakeLinear implements LinearAgentApi {
  readonly posts: Array<{ sessionId: string; activity: LinearActivity }> = [];
  async postActivity(_installationId: string, sessionId: string, activity: LinearActivity): Promise<void> {
    this.posts.push({ sessionId, activity });
  }
  async readPrompt(): Promise<null> {
    return null;
  }
  async updateSession(): Promise<void> {}
  async issueDelegation(): Promise<{ issueUuid: string; delegatedToApp: boolean } | null> {
    return { issueUuid: `uuid-${ISSUE_ID}`, delegatedToApp: true };
  }
  async suggestRepositories(): Promise<readonly RepositorySuggestion[]> {
    return [];
  }
}

function createdEnvelope(newId: () => string, now: number) {
  const body = {
    organizationId: ORG_ID,
    agentSession: { id: SESSION_ID, issue: { identifier: ISSUE_ID, url: `https://linear.app/pilot/issue/${ISSUE_ID}?${SENTINEL}` }, creatorId: ACTOR_ID, comment: { body: `start please ${SENTINEL}` } },
  };
  return { v: 1 as const, kind: 'created' as const, sessionId: SESSION_ID, provider: 'linear' as const, workspaceId: ORG_ID, eventId: newId(), receivedAt: now, actorId: ACTOR_ID, body: JSON.stringify(body) };
}

function stopEnvelope(newId: () => string, now: number) {
  const body = { organizationId: ORG_ID, agentSession: { id: SESSION_ID, issue: { identifier: ISSUE_ID, url: null } }, agentActivity: { id: 'activity-stop', userId: ACTOR_ID, signal: 'stop' } };
  return { v: 1 as const, kind: 'prompted' as const, sessionId: SESSION_ID, provider: 'linear' as const, workspaceId: ORG_ID, eventId: newId(), receivedAt: now, actorId: ACTOR_ID, body: JSON.stringify(body) };
}

function installView(startEnabled: boolean): DelegationInstall {
  return { provider: 'linear', installationId: ORG_ID, capabilities: startEnabled ? { start: true, stop: true, steer: true } : {} };
}

interface Counters {
  launches: number;
  delegateLinearCalls: number;
}

function fakeDeps(home: string, counters: Counters, now: number) {
  const sessions = new LinearSessionStore(() => join(home, 'linear-sessions.json'));
  const api = new FakeLinear();
  const followers: Promise<void>[] = [];
  const deps = {
    sessions,
    stopConversation: async () => ({ status: 200, body: {} }),
    workAgentAction: async () => 'start' as const,
    api: () => api,
    delegationEnabled: async () => true,
    listProjects: async () => [],
    resolveProject: (identifier: string) => (identifier === ISSUE_ID ? { projectKey: 'pilot', projectName: `Pilot ${SENTINEL}`, projectPath: '/pilot' } : null),
    missingHome: () => null,
    trackerOf: () => 'linear',
    bindPrefix: async () => ({ ok: false as const, reason: 'unknown_project' as const }),
    launch: async () => {
      counters.launches += 1;
      return { completion: Promise.resolve() };
    },
    now: () => now,
    log: () => undefined,
    follow: (work: Promise<void>) => followers.push(work),
    runningAgentOf: async () => null,
    pendingQuestions: async () => [],
    mirroredKeys: async () => [],
    answerQuestion: async () => ({ status: 200, body: { success: true, deliveryOk: true } }),
    messageAgent: async () => ({ delivered: true, queuedToMail: false }),
    createConversation: async () => ({ status: 201, body: {} }),
    messageConversation: async () => ({ status: 202, body: {} }),
    conversationLastMessageId: async () => null,
    isClosed: () => false,
  };
  const idle = async (): Promise<void> => {
    while (followers.length > 0) await Promise.all(followers.splice(0));
  };
  return { deps, idle, sessions };
}

function assertNoSentinelLeak(checks: readonly SliceCheck[]): void {
  for (const check of checks) {
    if (check.detail?.includes(SENTINEL)) throw new Error(`check "${check.name}" leaked the redaction sentinel in its detail`);
  }
}

async function decodeAndApply(
  envelope: ReturnType<typeof createdEnvelope>,
  install: DelegationInstall,
  ledger: IntegrationLedgerStore,
  now: number,
): Promise<{ result: DelegationDecodeResult; effects: readonly DelegationEffect[] }> {
  const result = decodeDelegation(envelope, install);
  const effects = await ledger.apply(result, now);
  return { result, effects };
}

async function enabledChecks(home: string, now: number): Promise<{ checks: SliceCheck[]; counters: Counters }> {
  const counters: Counters = { launches: 0, delegateLinearCalls: 0 };
  const { deps, idle } = fakeDeps(home, counters, now);
  const ledger = new IntegrationLedgerStore(() => join(home, 'ledger.json'));
  const context: IntegrationHandlerContext = { install: {} as IntegrationHandlerContext['install'], tokens: {} as IntegrationTokens, now };
  const newId = deterministicIds();

  const envelope = createdEnvelope(newId, now);
  const install = installView(true);
  const { effects } = await decodeAndApply(envelope, install, ledger, now);
  const runEffect = effects.find((effect): effect is Extract<DelegationEffect, { kind: 'run' }> => effect.kind === 'run');
  let startOutcome: Awaited<ReturnType<typeof delegateLinear>> | null = null;
  if (runEffect) {
    counters.delegateLinearCalls += 1;
    startOutcome = await delegateLinear(runEffect, context, deps, PASSED_OWNER);
  }
  await idle();
  const delegatedSessionStartsOnce: SliceCheck =
    startOutcome?.kind === 'done' && counters.launches === 1
      ? { name: 'delegated-session-starts-once', status: 'pass' }
      : { name: 'delegated-session-starts-once', status: 'fail', detail: startOutcome?.kind ?? 'no_effect' };

  const callsBeforeRedelivery = counters.delegateLinearCalls;
  const { effects: redeliveredEffects } = await decodeAndApply(envelope, install, ledger, now);
  const redeliveryIsDuplicate: SliceCheck =
    redeliveredEffects.length === 0 && counters.delegateLinearCalls === callsBeforeRedelivery
      ? { name: 'redelivery-is-duplicate', status: 'pass' }
      : { name: 'redelivery-is-duplicate', status: 'fail', detail: String(redeliveredEffects.length) };

  const stopEnv = stopEnvelope(newId, now);
  const { effects: stopEffects } = await decodeAndApply(stopEnv, install, ledger, now);
  const stopRunEffect = stopEffects.find((effect): effect is Extract<DelegationEffect, { kind: 'run' }> => effect.kind === 'run');
  let stopOutcome: Awaited<ReturnType<typeof delegateLinear>> | null = null;
  if (stopRunEffect) stopOutcome = await delegateLinear(stopRunEffect, context, deps, PASSED_OWNER);
  await idle();
  const sessionAfterStop = await deps.sessions.runOf(ISSUE_ID);
  const stopSignalStops: SliceCheck =
    stopOutcome?.kind === 'done' && sessionAfterStop?.state === 'stopped'
      ? { name: 'stop-signal-stops', status: 'pass' }
      : { name: 'stop-signal-stops', status: 'fail', detail: stopOutcome?.kind ?? 'no_effect' };

  return { checks: [delegatedSessionStartsOnce, redeliveryIsDuplicate, stopSignalStops], counters };
}

async function disabledChecks(home: string, now: number): Promise<{ checks: SliceCheck[]; counters: Counters }> {
  const counters: Counters = { launches: 0, delegateLinearCalls: 0 };
  const ledger = new IntegrationLedgerStore(() => join(home, 'ledger.json'));
  const newId = deterministicIds();

  const envelope = createdEnvelope(newId, now);
  const install = installView(false);
  const { effects } = await decodeAndApply(envelope, install, ledger, now);

  const noStartCapabilityDashboard: SliceCheck =
    effects.length === 1 && effects[0]!.kind === 'dashboard' && counters.delegateLinearCalls === 0
      ? { name: 'no-start-capability-dashboard', status: 'pass' }
      : { name: 'no-start-capability-dashboard', status: 'fail', detail: effects[0]?.kind ?? 'none' };

  return { checks: [noStartCapabilityDashboard], counters };
}

export const linearSlice: PilotSlice = {
  name: 'linear',
  async run(ctx: { now: number }): Promise<SliceOutcome> {
    const enabledHome = await mkdtemp(join(tmpdir(), 'factory-pilot-linear-enabled-'));
    const disabledHome = await mkdtemp(join(tmpdir(), 'factory-pilot-linear-disabled-'));
    try {
      const { checks: enabled, counters: enabledCounters } = await enabledChecks(enabledHome, ctx.now);
      const { checks: disabled, counters: disabledCounters } = await disabledChecks(disabledHome, ctx.now);
      assertNoSentinelLeak([...enabled, ...disabled]);
      return {
        slice: 'linear',
        enabled,
        disabled,
        sideEffects: { launches: enabledCounters.launches + disabledCounters.launches },
      };
    } finally {
      await rm(enabledHome, { recursive: true, force: true });
      await rm(disabledHome, { recursive: true, force: true });
    }
  },
};
