/**
 * PRD D-5 of PAN-8467 as a table: what runs in a trial, a peer and a normal dashboard. Each row asks the real
 * start door of its service.
 */
import { rmSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sweeps = vi.hoisted(() => {
  const started = new Set<string>();
  const service = (name: string) => () => { started.add(name); return () => {}; };
  return { started, service };
});
const records = vi.hoisted(() => ({ isAsked: false }));

vi.mock('../../overdeck/conversation-runtime.js', async (original) => ({
  ...await original<object>(), startConversationModelBackfill: sweeps.service('model backfill'),
}));
vi.mock('../../overdeck/conversation-wake.js', async (original) => ({
  ...await original<object>(), onSettleChanged: sweeps.service('settle listener'),
}));
vi.mock('../../../dashboard/server/services/pull-request-sync-service.js', () => ({
  startPullRequestSyncService: sweeps.service('pull request sync'), stopPullRequestSyncService: () => {},
}));
vi.mock('../../../dashboard/server/services/pull-request-watch-looks.js', () => ({
  startPullRequestWatchLooks: sweeps.service('pull request looks'),
}));
vi.mock('../../../dashboard/server/services/conversation-schedule-service.js', () => ({
  startConversationScheduleService: sweeps.service('schedules'), stopConversationScheduleService: () => {},
}));
vi.mock('../../../dashboard/server/services/conversation-settle-service.js', () => ({
  startConversationSettleService: sweeps.service('settle pass'), stopConversationSettleService: () => {},
}));
vi.mock('../../../dashboard/server/services/agent-token-sweep.js', () => ({
  startAgentTokenSweep: sweeps.service('token sweep'), stopAgentTokenSweep: () => {},
}));
vi.mock('../../overdeck/agent-request-records.js', () => ({
  agentRequestRecords: new Proxy({}, { get: () => () => { records.isAsked = true; return []; } }),
}));

import { stopConversationIdleSettleService } from '../../../dashboard/server/services/conversation-idle-settle-service.js';
import { startConversationSweeps, stopConversationSweeps } from '../../../dashboard/server/services/conversation-sweeps.js';
import { startConversationIdleSettleService } from '../../../dashboard/server/services/conversation-idle-settle-service.js';
import { startConversationLifecycleService, stopConversationLifecycleService } from '../../../dashboard/server/services/conversation-lifecycle.js';
import { _resetConnectionBreaksForTests, startConnectionBreaks } from '../../../dashboard/server/services/connection-break.js';
import { startKeptStartService, stopKeptStartService } from '../../../dashboard/server/services/kept-start-service.js';
import { startScheduledMessagePatrol, stopScheduledMessagePatrol } from '../../../dashboard/server/services/scheduled-message-patrol.js';
import { _resetUsageLimitHoldForTests, startUsageLimitHold } from '../../../dashboard/server/services/usage-limit-hold.js';
import { startAutoMergeExecutor, stopAutoMergeExecutor } from '../../../dashboard/server/services/auto-merge-executor.js';
import { startConflictRepairPatrol, stopConflictRepairPatrol } from '../../../dashboard/server/services/conflict-repair-patrol.js';
import { startMergeQueueTick, stopMergeQueueTick } from '../../../dashboard/server/services/merge-queue-service.js';
import { startOutOfBandMergePatrol, stopOutOfBandMergePatrol } from '../../../dashboard/server/services/out-of-band-merge-patrol.js';
import { hostsMachineLinks, isPeerDashboardProcess, resolveBootGates, servesOwnHome } from '../../boot-gates.js';
import { startSignInResumeWatch, stopSignInResumeWatch } from '../../overdeck/conversation-sign-in-resume.js';
import { makeTrial } from './trial-fixture.js';

const trial = makeTrial();
afterAll(() => { rmSync(trial.root, { recursive: true, force: true }); });

const KINDS: Record<string, Record<string, string>> = {
  trial: trial.env,
  peer: { OVERDECK_DISABLE_DEACON: '1' },
  normal: { OVERDECK_DISABLE_DEACON: '' },
};
/** No start of a row may do real work: every timer is a fake one and stays where it is. */
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  stopConversationSweeps();
  stopConversationIdleSettleService();
  stopConversationLifecycleService();
  _resetConnectionBreaksForTests();
  _resetUsageLimitHoldForTests();
  stopKeptStartService();
  stopScheduledMessagePatrol();
  stopSignInResumeWatch();
  stopAutoMergeExecutor();
  stopConflictRepairPatrol();
  stopMergeQueueTick();
  stopOutOfBandMergePatrol();
  sweeps.started.clear();
  records.isAsked = false;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const sweep = (name: string) => () => { startConversationSweeps(); return sweeps.started.has(name); };

type Row = [service: string, runsIn: string[], starts: () => unknown];
const ROWS: Row[] = [
  // main.ts asks these gates itself.
  ['the sync and the sweep of hidden sign-in terminals', ['trial', 'normal'], () => servesOwnHome()],
  ['the tracker poll, the update check and the other loops of a primary', ['normal'], () => !isPeerDashboardProcess()],
  ['the Deacon', ['normal'], () => resolveBootGates().deacon.enabled],
  ['machine links', ['normal'], () => hostsMachineLinks()],
  // These check it inside.
  ['usage limit hold', ['trial', 'normal'], () => startUsageLimitHold()],
  ['connection breaks', ['trial', 'normal'], () => startConnectionBreaks()],
  ['sign-in resume watch', ['trial', 'normal'], () => startSignInResumeWatch({ tick: async () => {} })],
  ['conversation lifecycle', ['trial', 'normal'], () => startConversationLifecycleService()],
  ['scheduled messages', ['trial', 'normal'], () => startScheduledMessagePatrol({ tick: async () => [], recover: () => 0 })],
  ['idle settle', ['trial', 'normal'], () => startConversationIdleSettleService({ sweep: async () => [] })],
  ['kept starts', ['trial', 'normal'], () => {
    const start = vi.fn();
    startKeptStartService({ driver: { start, stop: () => {}, wake: () => {} } as never });
    return start.mock.calls.length > 0;
  }],
  ['stored agent requests', ['trial', 'normal'], async () => {
    vi.resetModules();
    const { agentRequests } = await import('../../../dashboard/server/services/agent-requests.js');
    agentRequests.listPending();
    return records.isAsked;
  }],
  ['settle listener', ['trial', 'normal'], sweep('settle listener')],
  ['settle pass', ['trial', 'normal'], sweep('settle pass')],
  ['token sweep', ['trial', 'normal'], sweep('token sweep')],
  ['model backfill', ['normal'], sweep('model backfill')],
  ['pull request sync', ['normal'], sweep('pull request sync')],
  ['pull request looks', ['normal'], sweep('pull request looks')],
  ['schedules', ['normal'], sweep('schedules')],
  ['merge queue', ['normal'], () => startMergeQueueTick()],
  ['automatic merges', ['normal'], () => startAutoMergeExecutor()],
  ['conflict repair', ['normal'], () => startConflictRepairPatrol()],
  ['merges outside Overdeck', ['normal'], () => startOutOfBandMergePatrol()],
];

describe.each(Object.keys(KINDS))('a %s dashboard', (kind) => {
  it.each(ROWS)('%s', async (_service, runsIn, starts) => {
    for (const [name, value] of Object.entries(KINDS[kind]!)) vi.stubEnv(name, value);
    expect(Boolean(await starts())).toBe(runsIn.includes(kind));
  });
});
