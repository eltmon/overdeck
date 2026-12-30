/**
 * `pan conversations search` transcript leg (PAN-3771): calls the same
 * palette route the dashboard's command palette uses, so a bare query
 * searches transcript text and titles instead of the (often empty) session
 * summary catalog.
 */
import { callDashboard, errorText, isDashboardUnreachable } from '../dashboard-call.js';
import { isConversationIndexState, missingHarnessText, type ConversationIndexState } from '../../../lib/conversation-search/index-state.js';
import type { ConversationSemanticStatus } from '../../../lib/conversation-search/ranker.js';

export interface TranscriptSearchHit {
  conversationId: string;
  sessionId: string;
  title: string | null;
  projectKey: string | null;
  matchTier: 'title' | 'text' | 'path';
  hitCount: number;
  role: string;
  lastMatchAt: string | null;
  ts: string | null;
  archived: boolean;
  excerpt: string;
  excerptSegments: Array<{ text: string; match: boolean }>;
  parentSessionId: string | null;
  subagentId: string | null;
  [key: string]: unknown;
}

export type TranscriptSearchOutcome =
  | { kind: 'ok'; hits: TranscriptSearchHit[]; semantic: ConversationSemanticStatus | null; index: ConversationIndexState | null; coverage: string | null; durationMs: number }
  | { kind: 'unavailable'; reason: string };

export interface TranscriptSearchDeps {
  call: typeof callDashboard;
  now: () => number;
}

function parseSemantic(value: unknown): ConversationSemanticStatus | null {
  return value && typeof value === 'object' && typeof (value as { state?: unknown }).state === 'string'
    ? (value as ConversationSemanticStatus)
    : null;
}

export async function runTranscriptSearch(
  query: string,
  opts: { limit: number; offset: number },
  overrides?: Partial<TranscriptSearchDeps>,
): Promise<TranscriptSearchOutcome> {
  const deps: TranscriptSearchDeps = { call: callDashboard, now: () => Date.now(), ...overrides };
  const start = deps.now();
  const window = Math.min(50, opts.offset + opts.limit);
  const path = `/api/palette/search?q=${encodeURIComponent(query)}&limit=${window}`;

  let response: Response;
  try {
    response = await deps.call(path, { method: 'GET' });
  } catch (error) {
    if (isDashboardUnreachable(error)) {
      return { kind: 'unavailable', reason: `the dashboard is not running (${(error as Error).message}); start it with pan up` };
    }
    throw error;
  }

  if (!response.ok) {
    return { kind: 'unavailable', reason: `the dashboard refused it (HTTP ${response.status}: ${await errorText(response)})` };
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch (error) {
    return { kind: 'unavailable', reason: `the dashboard response could not be read (${(error as Error).message})` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'unavailable', reason: 'the dashboard returned an unexpected response' };
  }
  const body = parsed as Record<string, unknown>;
  const conversations = Array.isArray(body['conversations']) ? (body['conversations'] as TranscriptSearchHit[]) : [];
  const hits = conversations.slice(opts.offset, opts.offset + opts.limit);
  const semantic = parseSemantic(body['conversationSemantic']);
  const index = isConversationIndexState(body['conversationIndex']) ? body['conversationIndex'] : null;

  const coverage = missingHarnessText(body['conversationCoverage']);

  return { kind: 'ok', hits, semantic, index, coverage, durationMs: deps.now() - start };
}
