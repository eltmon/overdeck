/**
 * PAN-7161: GET /api/conversations/:name/outline?after=<position> — the messages of the user side and the
 * compactions of the whole conversation, from the stored transcript index.
 *
 * One request reads at most one step of the transcript, in a worker. While `complete` is false there is more:
 * ask again with the last position. `transcript` names the rows. When it changes, the file was replaced or
 * rewritten and positions no longer apply: drop the rows and ask again without `after`.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { isClaudeSessionFile, resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { jsonResponse } from '../http-helpers.js';
import type { OutlineRow, TranscriptOutline } from '../services/conversation/transcript-index.js';
import { runDashboardDbJob } from '../services/dashboard-db-task.js';
import { validateOrigin } from './origin-validation.js';

export interface ConversationOutline {
  /** False for a harness whose transcripts are not indexed yet. */
  readonly supported: boolean;
  readonly transcript: string | null;
  readonly complete: boolean;
  readonly rows: ReadonlyArray<Omit<OutlineRow, 'kind'> & { readonly kind: OutlineRow['kind'] | 'handoff' }>;
}

export async function readConversationOutline(
  conv: NonNullable<ReturnType<typeof getConversationByName>>,
  after: number,
): Promise<ConversationOutline> {
  const sessionFile = await resolveSessionFile(conv);
  if (sessionFile && !isClaudeSessionFile(sessionFile)) return { supported: false, transcript: null, complete: true, rows: [] };
  if (!sessionFile) return { supported: true, transcript: null, complete: true, rows: [] };
  const { transcript, complete, rows } = await runDashboardDbJob<TranscriptOutline>('transcriptOutline', { path: sessionFile, after });
  // The conversation has the document it was handed; the transcript does not say so.
  const handoffAt = conv.handoffDocPath !== null && after < 0 ? rows.findIndex((row) => row.kind !== 'compaction') : -1;
  return {
    supported: true,
    transcript,
    complete,
    rows: rows.map((row, i) => (i === handoffAt ? { ...row, kind: 'handoff' as const } : row)),
  };
}

export const conversationOutlineRouteLayer = HttpRouter.add(
  'GET',
  '/api/conversations/:name/outline',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    const params = yield* HttpRouter.params;
    const conv = getConversationByName(decodeURIComponent(params['name'] ?? ''));
    if (!conv) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
    const requested = new URL(request.url, 'http://localhost').searchParams.get('after');
    const after = requested === null ? -1 : Number(requested);
    if (!Number.isSafeInteger(after)) return jsonResponse({ error: 'after must be a position' }, { status: 400 });
    return jsonResponse(yield* Effect.promise(() => readConversationOutline(conv, after)));
  }),
);
