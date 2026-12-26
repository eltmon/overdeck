import { stat, watch } from 'node:fs/promises';
import { readClaudeTranscript } from './claude-transcript-reader.js';
import { parseConversationMessages } from './parser.js';
import type { ParseResult, ParseState } from './types.js';

export function gateSnapshotEmission(
  fileWasReset: boolean,
  newMessageCount: number,
  highWaterCount: number,
): { snapshot: boolean; highWaterCount: number; suppressedShrink: boolean } {
  if (!fileWasReset) {
    // Normal incremental delta — always a merge, never touches the high-water mark.
    return { snapshot: false, highWaterCount, suppressedShrink: false };
  }
  if (newMessageCount < highWaterCount) {
    // Transient truncate-rewrite read — downgrade to merge so the client keeps
    // its history. Do not lower the high-water mark.
    return { snapshot: false, highWaterCount, suppressedShrink: true };
  }
  // A genuine, non-shrinking full re-parse — safe to assert as the snapshot.
  return { snapshot: true, highWaterCount: newMessageCount, suppressedShrink: false };
}

// ─── File watcher ─────────────────────────────────────────────────────────────

/** How often the fs.watch path re-checks the file size against the parsed offset. */
export const RECONCILE_INTERVAL_MS = 5_000;

export interface ConversationWatchHandle {
  stop: () => void;
}

/**
 * Watch a JSONL session file for appends. Calls `callback` with parse results
 * when new content is detected. Uses fs.watch with 500ms polling fallback.
 *
 * Returns a handle with `stop()` to clean up.
 */
export function watchConversation(
  sessionFile: string,
  callback: (result: ParseResult) => void | Promise<void>,
  options: { byteOffset?: number; priorState?: ParseState } = {},
): ConversationWatchHandle {
  let byteOffset = options.byteOffset ?? 0;
  let priorState: ParseState | undefined = options.priorState;
  let stopped = false;
  let isParsing = false;
  // A change that arrived mid-parse. Without this flag the append it signalled
  // was silently dropped until the next event — which, for the last line of a
  // turn, never comes.
  let changePending = false;
  let abortController: AbortController | null = null;
  let pollInterval: ReturnType<typeof setTimeout> | null = null;
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  // PAN-6558: log the first missed-append reconcile per watcher, never one per tick.
  let reconcileMissLogged = false;

  async function handleChange(): Promise<void> {
    if (stopped) return;
    if (isParsing) {
      changePending = true;
      return;
    }
    isParsing = true;
    try {
      const result = await parseConversationMessages(sessionFile, byteOffset, priorState);
      if (result.byteOffset < byteOffset) {
        // File was truncated or rotated — reset to full re-parse
        byteOffset = 0;
        priorState = undefined;
        const { result: fullResult } = await readClaudeTranscript(sessionFile);
        if (fullResult.byteOffset > 0) {
          byteOffset = fullResult.byteOffset;
          priorState = {
            pendingToolUse: fullResult.pendingToolUse,
            unresolvedResults: fullResult.unresolvedResults,
            lastSequence: fullResult.lastSequence,
            planToolUseIds: fullResult.planToolUseIds,
            proposedPlan: fullResult.proposedPlan,
            latestAssistantUsage: fullResult.latestAssistantUsage,
            observedEffort: fullResult.observedEffort,
            contextBoundaryOffset: fullResult.contextBoundaryOffset,
            permissionMode: fullResult.permissionMode,
            countedUsageIds: fullResult.countedUsageIds,
            fileEditsByAssistantId: fullResult.fileEditsByAssistantId,
            pendingAssistantId: fullResult.pendingAssistantId,
            orphanToolUseIds: fullResult.orphanToolUseIds,
          };
          // Include in-flight tools so the live view shows pending work
          const workLog = [...fullResult.workLog, ...fullResult.pendingToolUse.values()];
          await callback({ ...fullResult, workLog });
        }
      } else if (result.byteOffset > byteOffset) {
        byteOffset = result.byteOffset;
        priorState = {
          pendingToolUse: result.pendingToolUse,
          unresolvedResults: result.unresolvedResults,
          lastSequence: result.lastSequence,
          planToolUseIds: result.planToolUseIds,
          proposedPlan: result.proposedPlan,
          latestAssistantUsage: result.latestAssistantUsage,
          observedEffort: result.observedEffort,
          contextBoundaryOffset: result.contextBoundaryOffset,
          permissionMode: result.permissionMode,
          countedUsageIds: result.countedUsageIds,
          fileEditsByAssistantId: result.fileEditsByAssistantId,
          pendingAssistantId: result.pendingAssistantId,
          orphanToolUseIds: result.orphanToolUseIds,
        };
        // Include in-flight tools so the live view shows pending work
        const workLog = [...result.workLog, ...result.pendingToolUse.values()];
        await callback({ ...result, workLog });
      }
    } catch {
      // File may have been rotated or is temporarily unavailable
    } finally {
      isParsing = false;
    }
    if (changePending && !stopped) {
      changePending = false;
      await handleChange();
    }
  }

  // Try fs.watch first (inotify on Linux)
  // Create AbortController synchronously so stop() can always abort,
  // even if called before the async startWatch() body runs.
  abortController = new AbortController();

  async function startWatch(): Promise<void> {
    let failure: NodeJS.ErrnoException | null = null;
    try {
      const watcher = watch(sessionFile, { signal: abortController!.signal });
      for await (const _event of watcher) {
        await handleChange();
      }
    } catch (err) {
      // Fall through to the polling fallback below.
      failure = err as NodeJS.ErrnoException;
    }
    // The iterator can also end without throwing (watcher closed by the
    // runtime, inode replaced). Either way the subscription is still open, so
    // never leave it with no change source at all.
    if (!stopped) {
      // PAN-6558: the only record of fs.watch giving up (an abort on stop is normal and silent).
      console.warn(`[conv-watch] fs.watch ${failure ? `failed (${failure.code ?? failure.message})` : 'ended'} for ${sessionFile}; polling every 500 ms`);
      stopReconcile();
      startPolling();
    }
  }

  // Safety net for the fs.watch path: inotify can miss or coalesce events
  // (and the subscription has no other way to learn the file grew), which
  // left the reader frozen until a page refresh re-subscribed. Compare the
  // on-disk size with what we have parsed and re-parse on any difference.
  function startReconcile(): void {
    async function reconcile(): Promise<void> {
      if (stopped) return;
      try {
        const info = await stat(sessionFile);
        if (info.size !== byteOffset) {
          // A running parse explains unread bytes; otherwise fs.watch missed the append.
          if (!isParsing && !reconcileMissLogged) {
            reconcileMissLogged = true;
            console.warn(`[conv-watch] reconcile found ${info.size - byteOffset} unread bytes in ${sessionFile}; fs.watch missed them`);
          }
          await handleChange();
        }
      } catch {
        // Missing or unreadable file — the next tick retries.
      }
      if (!stopped && reconcileTimer !== null) reconcileTimer = setTimeout(reconcile, RECONCILE_INTERVAL_MS);
    }
    reconcileTimer = setTimeout(reconcile, RECONCILE_INTERVAL_MS);
  }

  function stopReconcile(): void {
    if (reconcileTimer !== null) {
      clearTimeout(reconcileTimer);
      reconcileTimer = null;
    }
  }

  function startPolling(): void {
    async function poll(): Promise<void> {
      if (stopped) return;
      await handleChange();
      pollInterval = setTimeout(poll, 500);
    }
    pollInterval = setTimeout(poll, 500);
  }

  // Start watch; polling is only a fallback when fs.watch itself fails.
  startWatch();
  startReconcile();

  return {
    stop() {
      stopped = true;
      if (abortController) {
        abortController.abort();
        abortController = null;
      }
      if (pollInterval !== null) {
        clearTimeout(pollInterval);
        pollInterval = null;
      }
      stopReconcile();
    },
  };
}
