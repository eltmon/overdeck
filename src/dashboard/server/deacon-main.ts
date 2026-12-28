import { emitActivityEntry, setActivityEventStoreProvider } from '../../lib/activity-logger.js';
import { getAgentState } from '../../lib/agents.js';
import { setCloisterEventStoreProvider, getCloisterService } from '../../lib/cloister/service.js';
import {
  runDeaconLitePatrol,
  setAgentStoppedNotifier,
  setAgentStatusChangedNotifier,
  setPatrolRunObserver,
} from '../../lib/cloister/deacon-lite.js';
import { buildAgentStatusChangedPayload, buildConfirmedDeadAgentEvents } from '../../lib/cloister/agent-status-events.js';
import { onCloseOutOutlookChanged } from '../../lib/cloister/close-out-outlook.js';
import { createDeaconEventClient } from '../../lib/cloister/deacon-event-client.js';
import { startDeaconGitHubBudget } from '../../lib/github-quota/budget-link.js';
import { flushLedgerWrites } from '../../lib/github-quota/ledger.js';
import { askServerForLooks, useLocalGitHubDoor } from '../../lib/github-quota/local-door-client.js';
import { answerGhApiReadsInProcess } from '../../lib/github-quota/run-gh.js';
import { startRemoteGitHubLocalState } from '../../lib/github-state/remote-local-state.js';
import { ensureInternalToken } from '../../lib/internal-token.js';
import { startDataModeWatch } from '../../lib/network/data-mode.js';
import { readDataModeSetting } from '../../lib/network/data-mode-setting.js';
import { adoptStartHoldFromParent, heldStart, releaseStartHold } from '../../lib/network/start-hold.js';
import { flushKeptAnswers, KeptAnswers } from '../../lib/kept-answers.js';
import { keepReapedIssues } from '../../lib/cloister/closed-issue-reaper.js';
import { keepPullRequestAnswers, setPullRequestLooks } from '../../lib/cloister/pr-facts-preview.js';
import type { DomainEvent } from '@overdeck/contracts';
import { startAgentStateFullLook } from './services/agent-state-full-look.js';
import { primeRemoteAgentFolders } from '../../lib/remote/remote-agent-folders.js';

// PAN-7396: before anything reads the environment to start a process.
adoptStartHoldFromParent();
startDeaconGitHubBudget(); // PAN-7438: before anything can ask GitHub
// PAN-7439: the dashboard server sends the requests of this process, and looks at pull requests for both.
useLocalGitHubDoor('deacon');
answerGhApiReadsInProcess();
setPullRequestLooks(askServerForLooks);
const dataMode = startDataModeWatch(readDataModeSetting);

function internalDashboardUrl(): string {
  const port = Number.parseInt(process.env.API_PORT ?? process.env.PORT ?? '3011', 10);
  return process.env.OVERDECK_INTERNAL_DASHBOARD_URL ?? `http://127.0.0.1:${port}`;
}

const eventClient = createDeaconEventClient({
  dashboardUrl: internalDashboardUrl(),
  token: ensureInternalToken(),
});

function append(event: Omit<DomainEvent, 'sequence'>): void {
  eventClient.append(event);
}

function domainEvent(type: string, payload: unknown): Omit<DomainEvent, 'sequence'> {
  return {
    type,
    timestamp: new Date().toISOString(),
    payload,
  } as Omit<DomainEvent, 'sequence'>;
}

// PAN-7396: patrols read GitHub state from the dashboard, never from GitHub.
const stopGitHubLocalState = startRemoteGitHubLocalState({ dashboardUrl: internalDashboardUrl(), token: ensureInternalToken() });
keepReapedIssues(new KeptAnswers('reaped-issues')); // PAN-7441
keepPullRequestAnswers(new KeptAnswers('pull-requests-deacon')); // PAN-7420: the dashboard writes the other file
startAgentStateFullLook({ ownsNotes: false }); // PAN-7379: this process keeps its own lists of agents
setActivityEventStoreProvider(() => eventClient);
setCloisterEventStoreProvider(() => eventClient);

setAgentStoppedNotifier((agentId) => {
  try {
    // PAN-2633: heartbeat_dead means deacon-lite confirmed the session gone,
    // so the status event asserts no live pane.
    for (const event of buildConfirmedDeadAgentEvents(agentId, getAgentState(agentId))) append(event);
  } catch (err) {
    console.error('[deacon-child] Failed to append agent stopped/status event:', err);
  }
});

setAgentStatusChangedNotifier((state, previousStatus, hasLiveTmuxSession) => {
  append(domainEvent('agent.status_changed', buildAgentStatusChangedPayload(state, previousStatus, hasLiveTmuxSession)));
});

// PAN-3922: relay every completed tick to the supervisor over IPC so the
// dashboard process (which never runs deacon-lite itself) can report status.
setPatrolRunObserver((report) => {
  process.send?.({ type: 'patrol-done', at: report.at, error: report.error, held: heldStart()?.items ?? [] });
});

// PAN-7452: only this process knows when a merged issue closes by itself, and the dashboard shows it.
onCloseOutOutlookChanged((issueId, outlook) => {
  process.send?.({ type: 'close-out-outlook', issueId, outlook });
});

process.on('message', (message) => {
  if (!message || typeof message !== 'object') return;
  if ((message as { type?: unknown }).type === 'patrol') {
    void runDeaconLitePatrol().catch((err) => {
      console.error('[deacon-child] patrol request failed:', err);
    });
    return;
  }
  if ((message as { type?: unknown }).type === 'release-start-hold') {
    if (releaseStartHold() === null) return;
    void runDeaconLitePatrol().catch((err) => {
      console.error('[deacon-child] patrol after the start hold failed:', err);
    });
    return;
  }
  if ((message as { type?: unknown }).type === 'reload-config') {
    try {
      getCloisterService().reloadConfig();
    } catch (err) {
      console.error('[deacon-child] config reload request failed:', err);
    }
  }
});

let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[deacon-child] received ${signal}; stopping Cloister`);
  stopGitHubLocalState();
  dataMode.stop();
  try {
    getCloisterService().stop();
  } catch (err) {
    console.error('[deacon-child] Cloister stop failed:', err);
  }
  try {
    // PAN-2669: reap in-flight quality-gate process trees so restarts never
    // orphan vitest/build children that wedge future runs.
    const { killAllGateProcessGroups } = await import('../../lib/cloister/validation.js');
    const reaped = killAllGateProcessGroups();
    if (reaped > 0) console.log(`[deacon-child] reaped ${reaped} in-flight gate process group(s)`);
  } catch (err) {
    console.error('[deacon-child] gate process reap failed:', err);
  }
  await flushKeptAnswers(); // PAN-7419
  await eventClient.flushNow().catch(() => undefined);
  await flushLedgerWrites(); // PAN-7705
  process.exit(0);
}

process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('disconnect', () => void shutdown('SIGTERM'));

// PAN-7396: the first patrol already knows whether to spare the network. PAN-7188: it lists remote agents without a
// synchronous look into every agent folder.
void Promise.all([dataMode.ready, primeRemoteAgentFolders()]).then(() => getCloisterService().start()).catch((err) => {
  console.error('[deacon-child] Cloister start failed:', err);
  emitActivityEntry({
    source: 'supervisor',
    level: 'error',
    audience: 'feed',
    message: `Deacon child failed to start Cloister: ${err instanceof Error ? err.message : String(err)}`,
  });
  void eventClient.flushNow().finally(() => process.exit(1));
});
