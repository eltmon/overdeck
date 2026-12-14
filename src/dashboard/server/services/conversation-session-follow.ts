/**
 * Follow a conversation's current Claude session for a live transcript stream
 * (PAN-2652). Opens the stream on the resolved file, then re-resolves on two
 * triggers and switches when the resolved file differs from the current one:
 *   1. every session-changed notification from the write door
 *      (setConversationClaudeSessionId), an in-process event;
 *   2. every `recheckMs` (RECONCILE_INTERVAL_MS, 5 s), which catches a
 *      rotation the write door never announced in this process, such as a
 *      launcher-pin change or a write from another process (PAN-6558).
 * The first snapshot from a switched file carries reset: true so a shorter
 * fork replaces the view. A resolve that returns null or fails after the first
 * one keeps the current stream; it never tears a live view down. The listener
 * is registered before the first resolve, so a change that lands while that
 * resolve reads the row is never missed.
 */
import { stat } from 'node:fs/promises';

import { Effect, Queue, Stream } from 'effect';

import { findClaudeSessionFileById } from '../../../lib/overdeck/claude-session-file-search.js';
import { onConversationSessionChanged } from '../../../lib/overdeck/conversation-session-events.js';
import { resolveConversationClaudeSessionId } from '../../../lib/overdeck/conversation-claude-session.js';
import type { LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { sessionFilePath } from '../../../lib/runtimes/storage/claude-code.js';
import { subagentTranscriptPath } from './conversation/subagents.js';
import { RECONCILE_INTERVAL_MS } from './conversation/watch.js';
import { isPiSessionFile } from './pi-conversation-parser.js';

export interface FollowedTranscript { sessionFile: string; model: string | null }

interface TranscriptSwitch { transcript: FollowedTranscript | null; switched: boolean }

export function followConversationSession<E, R, Ev>(
  conversationName: string,
  resolve: () => Promise<FollowedTranscript | null>,
  open: (transcript: FollowedTranscript | null, switched: boolean) => Stream.Stream<Ev, E, R>,
  recheckMs: number = RECONCILE_INTERVAL_MS,
): Stream.Stream<Ev, E, R> {
  const switches = Stream.callback<TranscriptSwitch>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        let closed = false;
        let resolving = false;
        let current: string | null = null;
        const offer = (next: TranscriptSwitch) => {
          if (closed) return;
          try { Queue.offerUnsafe(queue, next); } catch { /* disconnected */ }
        };
        // Resolves run one at a time, in order, so the first offer always comes first.
        let chain: Promise<void> = Promise.resolve();
        const enqueue = (step: () => Promise<void>) => {
          chain = chain.then(async () => {
            if (closed) return;
            resolving = true;
            try { await step(); } finally { resolving = false; }
          });
        };
        const reresolve = (fromTimer: boolean) => enqueue(async () => {
          const transcript = await resolve().catch(() => null);
          if (closed || !transcript || transcript.sessionFile === current) return;
          current = transcript.sessionFile;
          if (fromTimer) {
            console.log(`[conv-stream] ${conversationName}: transcript re-resolved to ${transcript.sessionFile} without a session-change notice`);
          }
          offer({ transcript, switched: true });
        });

        const off = onConversationSessionChanged(conversationName, () => reresolve(false));
        enqueue(async () => {
          const transcript = await resolve().catch((error: unknown) => {
            console.warn(`[conv-stream] ${conversationName}: first transcript resolve failed: ${error instanceof Error ? error.message : String(error)}`);
            return null;
          });
          current = transcript?.sessionFile ?? null;
          offer({ transcript, switched: false });
        });
        const timer = setInterval(() => { if (!resolving) reresolve(true); }, recheckMs);
        return () => {
          closed = true;
          clearInterval(timer);
          off();
        };
      }),
      (release) => Effect.sync(release),
    ),
  );
  return switches.pipe(Stream.switchMap(({ transcript, switched }) => open(transcript, switched)));
}

/** PAN-6558: the file a reload reads (conversation-reads.ts resolveSessionFile): the computed path when it exists, else the session's file in any project dir. */
async function currentSessionFile(cwd: string, sessionId: string): Promise<string> {
  const computed = sessionFilePath(cwd, sessionId);
  if (await stat(computed).then(() => true, () => false)) return computed;
  return (await findClaudeSessionFileById(sessionId)) ?? computed;
}

/**
 * The Claude transcript a conversation stream reads: the resolved session's
 * file, or its subagent transcript when `agentId` is set. Null when no session
 * resolves, and for Pi session files, which use a different JSONL schema and
 * must not be routed through the Claude-only incremental watcher.
 */
export async function resolveConversationTranscriptFile(
  conv: LegacyConversation,
  agentId?: string,
): Promise<string | null> {
  const sessionId = await resolveConversationClaudeSessionId(conv);
  const parentSessionFile = sessionId ? await currentSessionFile(conv.cwd, sessionId) : null;
  const sessionFile = parentSessionFile && agentId ? subagentTranscriptPath(parentSessionFile, agentId) : parentSessionFile;
  return sessionFile && !isPiSessionFile(sessionFile) ? sessionFile : null;
}
