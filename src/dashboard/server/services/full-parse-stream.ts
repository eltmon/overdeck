import { Effect, Queue, Stream } from 'effect';
import { watch as fsWatch } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import type { ConversationEvent, ConversationResume, PanRpcError } from '@overdeck/contracts';
import type { ParseResult } from './conversation/types.js';
import { createTranscriptDelta } from './transcript-delta.js';
import { transcriptIdOf } from './conversation/window.js';
import { listCodexSubagents } from './conversation/codex-subagents.js';
import { startSubagentListPolling, type SubagentListPoller } from './conversation/subagents.js';

/** PAN-6558: how often an open full-parse stream checks its transcript's stat signature. */
export const FULL_PARSE_RECONCILE_MS = 5_000;
/** PAN-6558: how often it re-resolves the transcript path (findLatestRollout walks the tree). */
export const FULL_PARSE_RERESOLVE_MS = 30_000;

/**
 * Watch full-parser transcripts and emit an initial snapshot followed by changed rows for harnesses without incremental parsing.
 * Path resolution, file watching, debounce state, and event emission stay on the main
 * thread. Callers supply a parser callback that sends CPU-bound parsing through the
 * dashboard DB worker's parse lane via the job door.
 *
 * Once the transcript has content, the 2 s discovery poll stops and two safety nets
 * remain beside the directory watcher (PAN-6558): every FULL_PARSE_RECONCILE_MS the
 * stream stats the file and re-reads it when the signature changed or the last parse
 * failed, and every FULL_PARSE_RERESOLVE_MS it re-resolves the path and switches when
 * the transcript moved (for example a Codex thread on a new rollout file).
 */
export function streamResolvedFullParseSnapshots(
  resolve: () => Promise<string | null>,
  parse: (file: string) => Promise<ParseResult>,
  model: string | null,
  // When true, "no transcript file resolved yet" is treated as an EMPTY (ready)
  // conversation rather than a still-discovering one. Interactive pi/codex
  // conversations write no transcript until their first turn, so a brand-new
  // one that is alive and simply waiting for the user's first message would
  // otherwise sit on "Discovering conversation…" forever. resolve() returns
  // null ONLY when no transcript exists on disk (a resumed conversation already
  // has its file), so emitting an empty snapshot here never blanks real history.
  unresolvedMeansEmpty = false,
  discoverSubagents = false,
  /** PAN-4558: what a resubscribing client already holds; applies to the first emission only. */
  resume?: ConversationResume,
): Stream.Stream<ConversationEvent, PanRpcError> {
  return Stream.callback<ConversationEvent, PanRpcError>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        let subagentPoller: SubagentListPoller | null = null;
        let latestWorkLog: ParseResult['workLog'] = [];
        let stopped = false;
        let resolving = false;
        let discoveryTimer: ReturnType<typeof setInterval> | null = null;
        let debounce: ReturnType<typeof setTimeout> | null = null;
        let watcher: ReturnType<typeof fsWatch> | null = null;
        let watcherFailureLogged = false;
        let reconcileTimer: ReturnType<typeof setInterval> | null = null;
        let reconciling = false;
        let lastResolvedAt = 0;
        // The last emit threw; the next reconcile tick retries even with an unchanged signature.
        let lastEmitFailed = false;
        // FR-5 counters for the open/close log lines.
        const openedAt = Date.now();
        let emittedEvents = 0;
        let reconcileEmits = 0;
        let parsing = false;
        let pendingReparse = false;
        let sessionFile: string | null = null;
        // Whether we've already emitted the empty/ready snapshot for an
        // unresolved interactive conversation, so the 2s discovery poll doesn't
        // re-offer it on every tick.
        let announcedEmpty = false;
        // Lock onto a transcript only once we've actually parsed content from it.
        // A brand-new pi/codex conversation can briefly resolve to an empty
        // placeholder transcript while the real session is written under a
        // different (session-id) filename. The old code stopped discovery at the
        // FIRST resolved file and tailed that empty file forever — so the panel
        // showed the empty "How can I help you?" state until a manual refresh
        // re-subscribed. We keep re-resolving (and switch to the newest file)
        // until content appears, which also covers a watcher that misses appends.
        let hasContent = false;
        const delta = createTranscriptDelta(model, resume);
        let previousFile: { dev: number; ino: number; size: number; mtimeMs: number; generation?: number } | undefined;

        const stopDiscovery = () => {
          if (discoveryTimer) { clearInterval(discoveryTimer); discoveryTimer = null; }
        };

        const offer = (event: ConversationEvent) => {
          try {
            Queue.offerUnsafe(queue, event);
          } catch {
            // Queue shut down (client disconnected) — ignore.
          }
        };

        const emit = async (): Promise<void> => {
          if (!sessionFile || stopped) return;
          if (parsing) { pendingReparse = true; return; }
          parsing = true;
          try {
            const file = sessionFile;
            const parseStartedAt = Date.now();
            const before = await stat(file);
            const result = await parse(file);
            const after = await stat(file);
            // A writer may replace/truncate while parsing. Wait for the next
            // parse rather than publishing a mixed snapshot as an authoritative reset.
            if (before.dev !== after.dev || before.ino !== after.ino ||
              (after.size <= before.size && after.mtimeMs !== before.mtimeMs) || after.size < before.size) {
              pendingReparse = true;
              return;
            }
            const reset = previousFile !== undefined && (previousFile.dev !== before.dev ||
              previousFile.ino !== before.ino || before.size < previousFile.size ||
              (before.size === previousFile.size && before.mtimeMs !== previousFile.mtimeMs) ||
              previousFile.generation !== result.transcriptGeneration);
            previousFile = { dev: before.dev, ino: before.ino, size: before.size,
              mtimeMs: before.mtimeMs, generation: result.transcriptGeneration };
            if (stopped) return;
            latestWorkLog = result.workLog;
            if ((result.messages.length > 0 || result.workLog.length > 0) && !hasContent) {
              // Real content arrived — lock onto this file and stop polling.
              hasContent = true;
              stopDiscovery();
              lastResolvedAt = Date.now();
              reconcileTimer ??= setInterval(() => { void reconcile(); }, FULL_PARSE_RECONCILE_MS);
            }
            const event = delta(result, reset, transcriptIdOf(before));
            lastEmitFailed = false;
            if (event) {
              emittedEvents += 1;
              if (emittedEvents === 1) {
                console.log(`[conv-stream] full-parse open file=${file} first=${resume ? 'resume' : 'snapshot'} messages=${result.messages.length} workLog=${result.workLog.length} initialParseMs=${Date.now() - parseStartedAt}`);
              }
              offer(event);
            }
            if (discoverSubagents) {
              if (subagentPoller) await subagentPoller.refresh();
              else {
                const file = sessionFile;
                subagentPoller = await startSubagentListPolling(file, () => new Set(), offer,
                  () => listCodexSubagents(file, latestWorkLog));
                if (stopped) subagentPoller.stop();
              }
            }
          } catch {
            // Transient parse failure (read during a write): the next change event,
            // or the next reconcile tick, re-parses.
            lastEmitFailed = true;
          } finally {
            parsing = false;
            if (pendingReparse) { pendingReparse = false; void emit(); }
          }
        };

        const logWatcherFailure = (file: string, error: unknown) => {
          if (watcherFailureLogged) return;
          watcherFailureLogged = true;
          const reason = error instanceof Error ? error.message : String(error);
          console.warn(`[conv-stream] full-parse watcher failed for ${file}: ${reason}; the ${FULL_PARSE_RECONCILE_MS} ms reconcile keeps the stream updated`);
        };

        const watchFile = (file: string) => {
          try {
            // Watch the directory so atomic file replacement does not strand us
            // on the old inode. Ignore writes to unrelated transcripts.
            const attached = fsWatch(dirname(file), (_event, filename) => {
              if (stopped || (filename && filename.toString() !== basename(file)) || debounce) return;
              debounce = setTimeout(() => { debounce = null; void emit(); }, 300);
            });
            watcher = attached;
            // An unhandled 'error' would throw; the discovery poll or the reconcile re-parses instead.
            attached.on('error', (error) => {
              logWatcherFailure(file, error);
              try { attached.close(); } catch { /* ignore */ }
              if (watcher === attached) watcher = null;
            });
          } catch (error) {
            // The discovery poll (before content) or the reconcile (after) still re-parses.
            logWatcherFailure(file, error);
          }
        };

        const switchTo = async (resolved: string): Promise<void> => {
          if (watcher) { try { watcher.close(); } catch { /* ignore */ } watcher = null; }
          subagentPoller?.stop();
          subagentPoller = null;
          sessionFile = resolved;
          // Attach first: appends during the initial parse must queue another read.
          if (!stopped) watchFile(resolved);
          await emit();
        };

        const reconcile = async (): Promise<void> => {
          if (stopped || !sessionFile || parsing || resolving || reconciling || debounce) return;
          reconciling = true;
          try {
            if (Date.now() - lastResolvedAt >= FULL_PARSE_RERESOLVE_MS) {
              lastResolvedAt = Date.now();
              const resolved = await resolve().catch(() => null);
              if (stopped) return;
              if (resolved && resolved !== sessionFile) {
                console.log(`[conv-stream] full-parse switch ${sessionFile} -> ${resolved}`);
                await switchTo(resolved);
                return;
              }
            }
            const file = sessionFile;
            const info = await stat(file).catch(() => null);
            if (!info || stopped || file !== sessionFile) return;
            const changed = !previousFile || previousFile.dev !== info.dev || previousFile.ino !== info.ino ||
              previousFile.size !== info.size || previousFile.mtimeMs !== info.mtimeMs;
            if (changed || lastEmitFailed) {
              reconcileEmits += 1;
              if (reconcileEmits === 1) {
                console.log(`[conv-stream] full-parse reconcile re-read ${file}: the watcher reported no change`);
              }
              await emit();
            }
          } finally {
            reconciling = false;
          }
        };

        const tryResolve = async (): Promise<void> => {
          if (stopped || resolving || hasContent) return;
          resolving = true;
          try {
            const resolved = await resolve();
            if (stopped) return;
            if (!resolved) {
              // No transcript on disk yet. For an interactive conversation that
              // means it is brand-new and waiting for its first turn — show the
              // ready (empty) state like claude-code, not an endless
              // "Discovering…" spinner. Emit once; keep polling so the first
              // turn's transcript switches us to showing real content.
              if (unresolvedMeansEmpty) {
                if (!sessionFile && !announcedEmpty) {
                  announcedEmpty = true;
                  offer({ kind: 'messages', messages: [], workLog: [], streaming: false, snapshot: true });
                }
                return;
              }
              // Only announce "discovering" before we've ever resolved a file, so
              // we don't blank an already-shown (empty) snapshot.
              if (!sessionFile) offer({ kind: 'discovering' });
              return;
            }
            if (resolved !== sessionFile) {
              // First resolution, or a newer transcript appeared — point the
              // watcher at it and re-parse.
              await switchTo(resolved);
            } else {
              // Same (still-empty) file resolved — re-parse in case it grew
              // without firing a watch event (some FS/watch combos miss appends).
              await emit();
            }
          } catch {
            // Discovery races file creation; the next poll retries resolution.
          } finally {
            resolving = false;
          }
        };

        // Return the cleanup handle immediately, even when initial parsing is
        // still in flight, so disconnects can close watchers and timers at once.
        void tryResolve();
        if (!hasContent) {
          // Keep polling until the transcript has real content. Cheap readdir+stat
          // every 2s; self-stops via stopDiscovery() the moment content is parsed.
          discoveryTimer = setInterval(() => { void tryResolve(); }, 2000);
        }

        return {
          stop: () => {
            if (!stopped) {
              console.log(`[conv-stream] full-parse close file=${sessionFile ?? '-'} deltas=${Math.max(0, emittedEvents - 1)} reconciles=${reconcileEmits} lifetimeMs=${Date.now() - openedAt}`);
            }
            stopped = true;
            subagentPoller?.stop();
            if (discoveryTimer) { clearInterval(discoveryTimer); discoveryTimer = null; }
            if (reconcileTimer) { clearInterval(reconcileTimer); reconcileTimer = null; }
            if (debounce) { clearTimeout(debounce); debounce = null; }
            if (watcher) { try { watcher.close(); } catch { /* ignore */ } }
          },
        };
      }),
      (handle) => Effect.sync(() => handle.stop()),
    ),
  );
}
