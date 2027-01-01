/** Who may read which source of the one Needs you list (PAN-7177, PAN-7283). */
import { requiredScopeFor } from '../route-scopes.js';
import { NEEDS_YOU_INPUT_ROUTES, type NeedsYouReader } from './needs-you-list.js';
import type { NeedsYouFeedName } from './needs-you-state.js';

/** Their own routes answer only the operator's session or the internal token. */
const ROOT_FEEDS: ReadonlySet<NeedsYouFeedName> = new Set(['mcpSignIns', 'connectorRequests', 'connectorNotices', 'chatPlaces', 'budgetHolds']);

/** PAN-7881: the kinds of `isPersonCredential`. Messages of other people are for nobody else, not even the internal token. */
const PERSON_KINDS: ReadonlySet<string | undefined> = new Set(['root-session', 'device', 'phone']);

export interface NeedsYouCaller {
  kind: string | undefined;
  viaChannel: boolean;
  scopes: readonly string[];
}

/**
 * Each source of the list follows the access rule of its own route, so the list gives no caller more than those routes do.
 * `questionTitles` (PAN-8361) also builds the questions into a token's list. Only for an answer that sends such a caller
 * no more of a question than its title and asker (`listEntry` of `GET /api/needs-you`), never for one that sends whole items.
 */
export function needsYouReader(caller: NeedsYouCaller, options: { questionTitles?: boolean } = {}): NeedsYouReader {
  return {
    feed: (name) => mayReadFeed(name, caller) || (name === 'questions' && options.questionTitles === true && caller.kind === 'token'),
    input: (name) => {
      // PAN-8187: the route of the managed bots answers a person only, whatever scopes a token has.
      if (name === 'managedBots' && !PERSON_KINDS.has(caller.kind)) return false;
      const route = NEEDS_YOU_INPUT_ROUTES[name];
      return route === null || caller.scopes.includes('admin') || caller.scopes.includes(requiredScopeFor('GET', route));
    },
  };
}

export function mayReadFeed(name: NeedsYouFeedName, caller: Pick<NeedsYouCaller, 'kind' | 'viaChannel'>): boolean {
  if (name === 'toApprove') return PERSON_KINDS.has(caller.kind);
  if (name === 'fleet') return !caller.viaChannel || caller.kind === 'phone';
  // PAN-7201: this answer holds every question, and an agent's token may read only its own (`GET /api/questions`).
  if (name === 'questions') return caller.kind !== undefined && caller.kind !== 'token';
  return caller.kind === 'root-session' || caller.kind === 'internal-token' || !ROOT_FEEDS.has(name);
}

