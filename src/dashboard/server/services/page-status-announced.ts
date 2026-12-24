/**
 * page-status-announced (PAN-7355) — the answers of `page-status.ts` that replaced
 * the polls of the Command Deck and its sidebar.
 *
 * For a `large` one the stream sends only its name, and the page reads the answer's
 * own route, which keeps its own access rule. What `read` returns for it never
 * leaves the server: it is only what counts as a change. So it holds the parts that
 * a page shows, and leaves out what moves by itself, such as a duration or a load.
 *
 * `everyMs` is at most the interval of the poll that the source replaced, so new
 * data shows as fast as before. The modules are imported on first use, as in
 * `page-status.ts`; none of them may import that file.
 */
import type { HealthReason } from '@overdeck/contracts';
import type { WatchedSource } from './watched-reads.js';

/** The route that a page reads after a change. Its access rule decides who learns that it changed from `GET /api/page-status`. */
export const ANNOUNCED_ROUTES = {
  conversations: '/api/conversations',
  scheduledMessages: '/api/conversations/-/scheduled-messages',
  systemHealth: '/api/system/health',
  machines: '/api/machines',
  githubApp: '/api/github/app',
  conversationSearch: '/api/settings/conversation-search/status',
  mergeTrain: '/api/merge-train/generations',
} as const;

/** The state and what is wrong, not the host's numbers. The file-watcher banner also shows how full that budget is, in whole percent. */
async function shownSystemHealth(): Promise<unknown> {
  const { state, host, admission, agents, services } = await (await import('./system-health-service.js')).getAcceptedSystemHealthSnapshot();
  const shown = (reasons: readonly HealthReason[], agentId = '') => reasons.map(({ domain, code, severity, observed }) =>
    [agentId, domain, code, severity, code.startsWith('host.linux.inotify_watches.') && observed !== undefined ? Math.round(observed) : null].join(' '));
  return {
    state,
    // Sorted: the order of the agents can follow the memory they use.
    reasons: [
      ...shown(host.reasons), ...shown(admission.reasons),
      ...agents.flatMap(({ id, reasons }) => shown(reasons, id)), ...services.flatMap(({ reasons }) => shown(reasons)),
    ].sort(),
  };
}

/** Which machines there are and how each link stands, not their load or their last heartbeat. */
async function shownMachines(): Promise<unknown> {
  const { self: { load: _, ...self }, links, inbound } = await (await import('../routes/machines.js')).buildMachinesResponse();
  return { self, links: links.map(({ id, label, state, hidden }) => [id, label, state, hidden]), inbound: inbound.map(({ tokenId }) => tokenId) };
}

async function shownConversationSearch(): Promise<unknown> {
  const { health: { lastSuccessAt: _, ...health }, ...status } = await (await import('./conversation-search-status.js')).getConversationSearchStatus();
  return { ...status, health };
}

async function shownMergeTrain(): Promise<unknown> {
  const { getMergeTrainGenerationsPayload, mergeTrainMembersView } = await import('../routes/merge-train.js');
  return mergeTrainMembersView(await getMergeTrainGenerationsPayload());
}

export const announcedSources: Record<keyof typeof ANNOUNCED_ROUTES, WatchedSource> = {
  conversations: { everyMs: 10_000, large: true, read: async () => (await import('./conversation-list-mark.js')).conversationListMark() },
  // One small query. The page compares the stamp of the conversation it shows.
  scheduledMessages: { everyMs: 10_000, read: async () => (await import('../../../lib/overdeck/conversation-scheduled-messages.js')).scheduledMessageStamps() },
  // `page-status.ts` also reads it after an event that names a new state.
  systemHealth: { everyMs: 15_000, large: true, read: shownSystemHealth },
  machines: { everyMs: 30_000, large: true, read: shownMachines },
  githubApp: { everyMs: 60_000, large: true, read: async () => (await import('./github-app-check-service.js')).gitHubAppCheckSnapshot() },
  conversationSearch: { everyMs: 60_000, large: true, read: shownConversationSearch },
  mergeTrain: { everyMs: 60_000, large: true, read: shownMergeTrain },
};
