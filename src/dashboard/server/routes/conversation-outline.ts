/**
 * PAN-7161: GET /api/conversations/:name/outline?after=<position> — the messages of the user side and the
 * compactions of the whole conversation, from the stored transcript index, with who sent each (PAN-7204).
 *
 * One request reads at most one step of the transcript, in a worker. While `complete` is false there is more:
 * ask again with the last position. `transcript` names the file; when it changes, `after` no longer applies.
 */
import { stat } from 'node:fs/promises';
import type { ConversationOutline } from '@overdeck/contracts';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { isClaudeSessionFile, resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { withOutlineSenders } from '../../../lib/overdeck/message-kinds.js';
import { jsonResponse } from '../http-helpers.js';
import type { TranscriptOutline } from '../services/conversation/transcript-index.js';
import { transcriptIdOf } from '../services/conversation/window.js';
import { runDashboardDbJob } from '../services/dashboard-db-task.js';
import { validateOrigin } from './origin-validation.js';

export const NOT_INDEXED: ConversationOutline = { supported: false, transcript: null, complete: true, rows: [] };

/** `?after=<position>`; -1 for the whole outline, null when it is no position. */
export function outlineAfterParam(url: string): number | null {
  const requested = new URL(url, 'http://localhost').searchParams.get('after');
  const after = requested === null ? -1 : Number(requested);
  return Number.isSafeInteger(after) ? after : null;
}

/** The outline of one Claude transcript. `session` is where its messages were delivered. */
export async function readTranscriptOutline(
  sessionFile: string | null,
  after: number,
  { session, isHandoff }: { session: string; isHandoff: boolean },
): Promise<ConversationOutline> {
  const info = sessionFile ? await stat(sessionFile).catch(() => null) : null;
  if (!sessionFile || !info) return { supported: true, transcript: null, complete: true, rows: [] };
  const { complete, rows } = await runDashboardDbJob<TranscriptOutline>('transcriptOutline', { path: sessionFile, after });
  // The conversation has the document it was handed; the transcript does not say so.
  const handoffMessageId = isHandoff && after < 0 ? rows.find((row) => row.kind !== 'compaction')?.messageId : undefined;
  return {
    supported: true,
    transcript: transcriptIdOf(info),
    complete,
    rows: withOutlineSenders(session, rows, handoffMessageId === undefined ? {} : { handoffMessageId }),
  };
}

async function readConversationOutline(
  conv: NonNullable<ReturnType<typeof getConversationByName>>,
  after: number,
): Promise<ConversationOutline> {
  const sessionFile = await resolveSessionFile(conv);
  if (sessionFile && !isClaudeSessionFile(sessionFile)) return NOT_INDEXED;
  return readTranscriptOutline(sessionFile, after, { session: conv.tmuxSession, isHandoff: conv.handoffDocPath !== null });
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
    const after = outlineAfterParam(request.url);
    if (after === null) return jsonResponse({ error: 'after must be a position' }, { status: 400 });
    return jsonResponse(yield* Effect.promise(() => readConversationOutline(conv, after)));
  }),
);
