/**
 * PAN-6058 (D-6): which live conversations may still use the account a switch
 * or a native swap moved away from.
 *
 * No per-session account record exists, so the rule is mechanical, by the
 * route a conversation's traffic takes:
 *
 *   harness `codex`                                  → codex-native
 *   harness `claude-code` (or none), OpenAI model    → codex-cliproxy
 *   harness `claude-code` (or none), no or Anthropic → claude-native
 *   anything else                                    → none
 *
 * The harness side comes from its `planAccountRoute` capability, never a
 * harness-name comparison.
 *
 * A change selects routes: claude → none (a native swap: a running Claude Code
 * session takes the new sign-in at its next request, so a restart would only
 * burn tokens, PAN-8182; a pool pin: Overdeck never sends Anthropic models
 * through CLIProxy); codex+pool → codex-cliproxy; codex+native → codex-native
 * and codex-cliproxy (the auth bridge refreshes codex-primary.json from the
 * native login). `claude-native` stays a route: the stranded scan in
 * claude-account-sessions.ts selects its sessions by it.
 *
 * Only conversations are listed: agents keep the old account until their next
 * spawn. `busy` is "not at a turn boundary"; the restart route never
 * restarts a busy one.
 */
import { getHarnessBehavior } from '@overdeck/contracts';

import { isSessionAtTurnBoundary } from '../../../lib/agents/liveness.js';
import { sessionOwners } from '../../../lib/overdeck/conversation-clear-chain.js';
import { listLiveConversationSessions } from '../../../lib/overdeck/conversation-liveness.js';
import { listActiveConversations, type LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { getProviderForModel } from '../../../lib/providers.js';

export interface AffectedConversation {
  name: string;
  title: string | null;
  busy: boolean;
}

export type AccountChange = 'pool' | 'native';

type TrafficRoute = 'codex-native' | 'codex-cliproxy' | 'claude-native';

export interface AffectedConversationsDeps {
  listConversations: () => LegacyConversation[];
  listLiveSessions: () => Promise<ReadonlySet<string> | null>;
  isAtTurnBoundary: (tmuxSession: string) => boolean;
}

const defaultDeps: AffectedConversationsDeps = {
  listConversations: () => listActiveConversations(),
  listLiveSessions: () => listLiveConversationSessions(),
  isAtTurnBoundary: isSessionAtTurnBoundary,
};

export const AFFECTED_CONVERSATIONS_MAX = 50;

/** The route a conversation's model traffic takes; null when it uses neither plan. */
export function conversationRoute(conv: Pick<LegacyConversation, 'harness' | 'model'>): TrafficRoute | null {
  const route = getHarnessBehavior(conv.harness).capabilities.planAccountRoute;
  if (route === 'codex-native') return 'codex-native';
  if (route === null) return null;
  if (conv.model === null) return 'claude-native';
  let provider: string;
  try {
    provider = getProviderForModel(conv.model).name;
  } catch {
    return null; // An unknown model id uses neither plan.
  }
  if (provider === 'openai') return 'codex-cliproxy';
  if (provider === 'anthropic') return 'claude-native';
  return null;
}

/** The routes a switch or swap for `provider` moves. */
export function affectedRoutes(provider: 'claude' | 'codex', change: AccountChange): readonly TrafficRoute[] {
  if (provider === 'claude') return [];
  return change === 'native' ? ['codex-native', 'codex-cliproxy'] : ['codex-cliproxy'];
}

/** Live conversations that may still use the old account, sorted by name, at most 50. */
export async function affectedConversations(
  provider: 'claude' | 'codex',
  change: AccountChange,
  overrides: Partial<AffectedConversationsDeps> = {},
): Promise<AffectedConversation[]> {
  const deps = { ...defaultDeps, ...overrides };
  const routes = affectedRoutes(provider, change);
  if (routes.length === 0) return [];
  const live = await deps.listLiveSessions();
  if (live === null) return [];
  // One row per live session, through its owner (PAN-4485): a /clear-superseded row is never listed.
  return sessionOwners(deps.listConversations()
    .filter((conv) => conv.status === 'active' && !conv.archivedAt && live.has(conv.tmuxSession)))
    .filter((conv) => {
      const route = conversationRoute(conv);
      return route !== null && routes.includes(route);
    })
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, AFFECTED_CONVERSATIONS_MAX)
    .map((conv) => ({ name: conv.name, title: conv.title, busy: !deps.isAtTurnBoundary(conv.tmuxSession) }));
}
