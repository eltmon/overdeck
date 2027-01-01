/**
 * Conversation housekeeping sweeps of the primary dashboard. Each writes
 * overdeck.db, so a peer dashboard starts none. A trial (PAN-8467) starts only those of its own conversations.
 * PAN-3822 PR sync, PAN-7624 looks at the watched PRs, PAN-4640 schedules, PAN-4655 idle-settle, PAN-4927 agent-token sweep,
 * PAN-6497 conversation model backfill (once at boot; never at route-module import),
 * PAN-7712 settle pass, and telling the clients when a conversation woke or settled.
 */
import { isPeerDashboardProcess, servesOwnHome } from '../../../lib/boot-gates.js';
import { startPullRequestSyncService, stopPullRequestSyncService } from './pull-request-sync-service.js';
import { startPullRequestWatchLooks } from './pull-request-watch-looks.js';
import { startConversationScheduleService, stopConversationScheduleService } from './conversation-schedule-service.js';
import { startConversationIdleSettleService, stopConversationIdleSettleService } from './conversation-idle-settle-service.js';
import { startConversationSettleService, stopConversationSettleService } from './conversation-settle-service.js';
import { startAgentTokenSweep, stopAgentTokenSweep } from './agent-token-sweep.js';
import { startConversationModelBackfill } from '../../../lib/overdeck/conversation-runtime.js';
import { invalidateConversationListEnrichmentCache } from '../../../lib/overdeck/conversation-list.js';
import { emitConversationSchedulesChanged } from '../../../lib/overdeck/conversation-schedules.js';
import { onSettleChanged } from '../../../lib/overdeck/conversation-wake.js';
import { resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';

let stopWatchLooks: (() => void) | null = null;
let stopSettleListener: (() => void) | null = null;

function publishSettleChange(names: readonly string[]): void {
  invalidateConversationListEnrichmentCache();
  for (const name of names) emitConversationSchedulesChanged(name);
}

export function startConversationSweeps(): void {
  if (!servesOwnHome()) return;
  if (!isPeerDashboardProcess()) {
    startConversationModelBackfill(resolveSessionFile);
    startPullRequestSyncService();
    console.log('[pr-sync] started (boot +30s, 60s sweep)');
    stopWatchLooks ??= startPullRequestWatchLooks();
    console.log('[pr-watch] started (on change, 5m slow look)');
    startConversationScheduleService();
    console.log('[schedules] started (boot +30s, 60s sweep)');
  }
  stopSettleListener ??= onSettleChanged(publishSettleChange);
  if (startConversationIdleSettleService()) console.log('[idle-settle] started (boot +2m, 15m sweep)');
  startConversationSettleService();
  console.log('[settle-pass] started (boot +45s, 60s pass)');
  startAgentTokenSweep();
  console.log('[agent-tokens] sweep started (boot +60s, 10m sweep)');
}

export function stopConversationSweeps(): void {
  stopPullRequestSyncService();
  stopWatchLooks?.();
  stopWatchLooks = null;
  stopSettleListener?.();
  stopSettleListener = null;
  stopConversationScheduleService();
  stopConversationIdleSettleService();
  stopConversationSettleService();
  stopAgentTokenSweep();
}
