import { Effect, Queue, Stream } from 'effect';
import { conversationWork } from '../../../lib/conversation-work.js';
import { stat } from 'node:fs/promises';
import type { ConversationEvent, ConversationResume, PanRpcError } from '@overdeck/contracts';
import { contextUsageFromParseResult, gateSnapshotEmission, watchConversation } from './conversation-service.js';
import { startBackgroundTaskPolling } from './conversation/background-tasks.js';
import { startSubagentListPolling, type SubagentListPoller } from './conversation/subagents.js';
import { projectWorkLog } from './conversation/wire-projection.js';
import { selectInitialWindow, selectResumeDelta, transcriptIdOf } from './conversation/window.js';
import { parseStateFromSnapshot, sharedTranscriptParser } from './shared-transcript-parser.js';

/**
 * Claude transcript stream for `subscribeConversationMessages`: a worker-backed
 * initial parse, then incremental deltas from the file watcher. Subagent list
 * polling runs only for the main transcript.
 *
 * PAN-4558: the first event is a windowed snapshot (newest rows plus a
 * `window` cursor), or, when the client's `resume` still matches the file,
 * only the rows it lacks. Every later snapshot is windowed and every delta is
 * wire-projected. With `opts.reset` (a switch to a forked session, PAN-2652)
 * a non-empty first snapshot carries `reset: true`.
 */

async function transcriptIdAt(sessionFile: string): Promise<string | undefined> {
  return stat(sessionFile).then(transcriptIdOf, () => undefined);
}

const claudeInitialSnapshot = sharedTranscriptParser('claude-window');

/** PAN-6467: a first subagent listing slower than this is logged; a warm listing takes milliseconds, so it flags only a cold scan. */
export const SLOW_SUBAGENT_LISTING_MS = 5_000;

export function streamClaudeTranscript(
  sessionFile: string,
  conversationName: string,
  model: string | null,
  agentId?: string,
  resume?: ConversationResume,
  opts: { reset?: boolean } = {},
): Stream.Stream<ConversationEvent, PanRpcError> {
  return Stream.callback<ConversationEvent, PanRpcError>((queue) =>
    Effect.acquireRelease(
      Effect.promise(async () => {
        const offer = (event: ConversationEvent) => {
          try { Queue.offerUnsafe(queue, event); } catch { /* disconnected */ }
        };
        const openedAt = Date.now();
        const label = agentId ? `${conversationName} agent=${agentId}` : conversationName;
        const initial = await claudeInitialSnapshot(sessionFile);
        const initialParseMs = Date.now() - openedAt;
        let currentByteOffset = initial.byteOffset;
        let currentContextUsage = contextUsageFromParseResult(initial, model);
        let highWaterCount = initial.messages.length;
        if (initial.messages.length === 0 && initial.workLog.length === 0 && currentByteOffset > 0) {
          console.warn(`[conv-stream] initial parse of ${conversationName} yielded no transcript content despite byteOffset=${currentByteOffset}`);
        }
        const priorState = parseStateFromSnapshot(initial);
        const transcript = await transcriptIdAt(sessionFile);
        const rows = {
          messages: initial.messages,
          workLog: [...initial.workLog, ...initial.pendingToolUse.values()],
          historyStartOffset: initial.historyStartOffset,
          historyFormat: initial.historyFormat,
        };
        const initialMetadata = {
          streaming: initial.streaming,
          proposedPlan: initial.proposedPlan,
          compactBoundaries: initial.compactBoundaries?.length ? initial.compactBoundaries : undefined,
          contextUsage: currentContextUsage,
        };
        const { resumed, firstRows } = conversationWork('selectFirstRows', sessionFile, () => {
          const delta = resume ? selectResumeDelta(rows, resume, transcript) : null;
          return { resumed: delta, firstRows: delta ?? selectInitialWindow(rows, transcript) };
        });
        if (resumed) {
          offer({ kind: 'messages', ...resumed, ...initialMetadata, snapshot: false, metadataSnapshot: true });
        } else {
          offer({
            kind: 'messages',
            ...firstRows,
            ...initialMetadata,
            snapshot: true,
            // An empty fallback never wipes what the client already shows. A
            // followed session switch (PAN-2652) replaces the view: a fork can be
            // shorter than the file it came from.
            ...((opts.reset || !!resume) && rows.messages.length + rows.workLog.length > 0 ? { reset: true } : {}),
          });
        }
        console.log(`[conv-stream] open ${label} first=${resumed ? 'resume' : 'snapshot'} messages=${firstRows.messages.length} workLog=${firstRows.workLog.length} initialParseMs=${initialParseMs}`);
        let deltas = 0;
        let pendingSubagentToolUseIds = new Set(initial.pendingToolUse.keys());
        // PAN-6467: deltas must not wait for the first subagent listing. A cold listing
        // (a new server process) reads every subagent transcript from byte 0 and can take minutes.
        let stopped = false;
        let subagentPoller: SubagentListPoller | null = null;
        if (!agentId) {
          const listingStartedAt = Date.now();
          void startSubagentListPolling(sessionFile, () => pendingSubagentToolUseIds, offer).then(
            (poller) => {
              const listingMs = Date.now() - listingStartedAt;
              if (listingMs > SLOW_SUBAGENT_LISTING_MS) {
                console.warn(`[conv-stream] ${conversationName}: first subagent listing took ${listingMs} ms; deltas were not blocked`);
              }
              if (stopped) poller.stop();
              else subagentPoller = poller;
            },
            (error) => console.warn(`[conv-stream] ${conversationName}: subagent polling failed to start:`, error),
          );
        }
        // PAN-6386: background Bash output tails for the main transcript only.
        const backgroundPoller = agentId ? null : await startBackgroundTaskPolling(sessionFile, offer);
        const handle = watchConversation(sessionFile, async (result) => {
          const fileWasReset = result.byteOffset < currentByteOffset;
          const gate = gateSnapshotEmission(fileWasReset, result.messages.length, highWaterCount);
          highWaterCount = gate.highWaterCount;
          currentByteOffset = result.byteOffset;
          currentContextUsage = contextUsageFromParseResult(result, model);
          pendingSubagentToolUseIds = new Set(result.pendingToolUse.keys());
          void subagentPoller?.refresh();
          if (gate.suppressedShrink) {
            console.warn(`[conv-stream] suppressed shrinking reset for ${conversationName}`);
          }
          const metadata = {
            streaming: result.streaming,
            proposedPlan: result.proposedPlan,
            compactBoundaries: result.compactBoundaries?.length ? result.compactBoundaries : undefined,
            contextUsage: currentContextUsage,
          };
          if (gate.snapshot) {
            // A reset may have replaced the file, so its transcript id is read again.
            const windowed = selectInitialWindow(result, await transcriptIdAt(sessionFile));
            offer({ kind: 'messages', ...windowed, ...metadata, snapshot: true, ...(fileWasReset ? { reset: true } : {}) });
            deltas++;
            // A reset clears the frontend's tasks. The poller's own periodic scan
            // can independently reach the same reset first and resend tasks before
            // this snapshot does, so a plain refresh() here can find everything
            // already matching what it last sent and send nothing to restore them
            // (PAN-6386 review). forceReplay() resends every currently tracked task
            // regardless.
            void (fileWasReset ? backgroundPoller?.forceReplay() : backgroundPoller?.refresh());
            return;
          }
          offer({ kind: 'messages', messages: result.messages, workLog: projectWorkLog(result.workLog), ...metadata, snapshot: false });
          deltas++;
          void backgroundPoller?.refresh();
        }, { byteOffset: initial.byteOffset, priorState });
        return {
          stop() {
            stopped = true;
            console.log(`[conv-stream] close ${label} deltas=${deltas} lifetimeMs=${Date.now() - openedAt}`);
            handle.stop();
            subagentPoller?.stop();
            backgroundPoller?.stop();
          },
        };
      }),
      (handle) => Effect.sync(() => handle.stop()),
    ),
  );
}
