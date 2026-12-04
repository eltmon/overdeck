import { open, stat } from 'node:fs/promises';
import type { ContextUsage, EffortLevel } from '@overdeck/contracts';
import { observedEffortFromRecord } from '../../../../lib/claude-effort-transcript.js';
import { MODEL_CAPABILITIES, resolveModelId } from '../../../../lib/model-capabilities.js';
import { __resetCompactBoundaryCacheForTests, findLastCompactBoundary } from './compact-boundary.js';
import { MAX_READ_BYTES, type JsonlEntry, type LatestAssistantUsage, type ParseResult } from './types.js';

type ModelCapability = (typeof MODEL_CAPABILITIES)[keyof typeof MODEL_CAPABILITIES];

/**
 * Compute "how full is the context window right now?" from the JSONL.
 *
 * Approach (matches Claude Code's terminal indicator):
 *   1. Find the last compact boundary so we only count tokens in the current
 *      window (post-compaction). For never-compacted sessions, scan the whole
 *      file.
 *   2. Find the last assistant message after the boundary with `usage` data.
 *   3. Sum `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`
 *      from that message — those are the tokens the model actually saw on
 *      its most recent turn, i.e. the live context size.
 *   4. Compare against the model's context window. If observed input ever
 *      exceeded the model's default (e.g. Claude Code 1M extended-context
 *      mode for Opus / Sonnet), promote the effective window to 1M.
 *
 * Previous implementation used `fileBytes / 4` as a token estimate. That
 * counts every byte of every tool result, MCP payload, and cached file
 * content in the JSONL, which routinely overshoots actual `input_tokens` by
 * 4-10x. Removed.
 *
 * Returns null when the model is unknown. Returns a zero-token snapshot when
 * the active window has no assistant usage yet.
 */
function resolveContextCapability(model: string | null): ModelCapability | null {
  const normalizedModel = model?.trim();
  if (!normalizedModel) return null;

  const resolvedModel = resolveModelId(normalizedModel);
  return Object.prototype.hasOwnProperty.call(MODEL_CAPABILITIES, resolvedModel)
    ? MODEL_CAPABILITIES[resolvedModel as keyof typeof MODEL_CAPABILITIES]
    : null;
}

function buildContextUsage(
  capability: ModelCapability,
  activeBytes: number,
  usageSummary: LatestAssistantUsage | null,
  observedEffort: EffortLevel | null,
): ContextUsage {
  if (!usageSummary) {
    // No assistant message with usage yet — return zeros against the
    // declared window so the meter renders an empty ring instead of nothing.
    return {
      activeBytes,
      estimatedTokens: 0,
      contextWindow: capability.contextWindow,
      percentUsed: 0,
      ...(observedEffort ? { lastEffort: observedEffort } : {}),
    };
  }

  // input + cache_read + cache_creation = total context the model received
  // on the last turn. output_tokens is the next-turn input from the model's
  // perspective, but for "how full is my window NOW?" the input side is the
  // honest answer — Claude Code's terminal uses the same convention.
  const liveContextTokens =
    usageSummary.lastInputTokens +
    usageSummary.lastCacheReadTokens +
    usageSummary.lastCacheCreationTokens;

  // 1M-context detection. Claude Code's extended-context mode (the
  // `context-1m-2025-08-07` beta) lets Opus / Sonnet see up to 1,000,000
  // tokens. We can't read the request headers, but if we've ever seen the
  // model accept more than its default window we know extended context is
  // active. Round up to the next plausible tier rather than guessing.
  //
  // PAN-3057: this is an ANTHROPIC-only inference. Applying it to proxied models
  // inverted the meter exactly when it mattered — a GPT-5.6 agent that crossed
  // its declared window got rescored against 1M, read ~18% full at 186K, and
  // could never trip the Deacon's 85% proactive-compaction high-water. For a
  // non-Anthropic model, observed-above-declared means the declared number is
  // stale, not that a 1M mode exists; fix the capability entry instead.
  const observedCeiling = Math.max(usageSummary.maxObservedInputTokens, liveContextTokens);
  const extendedContextPossible = capability.provider === 'anthropic';
  const effectiveContextWindow =
    extendedContextPossible && observedCeiling > capability.contextWindow
      ? Math.max(1_000_000, capability.contextWindow)
      : capability.contextWindow;

  const percentUsed = Math.min(
    100,
    Math.max(0, (liveContextTokens / effectiveContextWindow) * 100),
  );

  return {
    activeBytes,
    estimatedTokens: liveContextTokens,
    contextWindow: effectiveContextWindow,
    percentUsed,
    lastInputTokens: usageSummary.lastInputTokens,
    lastCacheReadTokens: usageSummary.lastCacheReadTokens,
    lastCacheCreationTokens: usageSummary.lastCacheCreationTokens,
    maxObservedInputTokens: usageSummary.maxObservedInputTokens,
    lastModel: usageSummary.lastModel,
    lastEffort: observedEffort,
    lastTurnAt: usageSummary.lastTimestamp,
  };
}

export function contextUsageFromParseResult(
  result: Pick<ParseResult, 'contextActiveBytes' | 'latestAssistantUsage' | 'observedEffort'>,
  model: string | null,
): ContextUsage | null {
  const capability = resolveContextCapability(model);
  if (!capability) return null;
  return buildContextUsage(capability, result.contextActiveBytes, result.latestAssistantUsage, result.observedEffort ?? null);
}

/**
 * Per-transcript usage fold (PAN-5812 FR-9). A live transcript only grows, so
 * each call applies just the bytes appended since the last one. The cache is
 * keyed by path; the model only picks the capability the fold is scored
 * against, so one fold serves every model.
 *
 * The fold restarts from the compact boundary when the inode changes (the
 * path was rewritten), the boundary moves (a new compaction), or the file did
 * not grow although its mtime changed (shrunk or modified in place). `scannedUpTo` stops at the last `\n`; an unterminated trailing
 * segment is applied to a copy for the returned value only and read again on
 * the next call (D-6). The fold is idempotent per line (last usage wins, max
 * input, last effort), so re-applying that segment is safe.
 */
interface UsageFold {
  usage: LatestAssistantUsage | null;
  maxObservedInputTokens: number;
  observedEffort: EffortLevel | null;
}

interface UsageReadState {
  ino: number;
  size: number;
  mtimeMs: number;
  boundaryOffset: number;
  scannedUpTo: number;
  /** Fold of every complete line in [boundaryOffset, scannedUpTo). */
  fold: UsageFold;
  /** `fold` plus the unterminated trailing segment, if any: what callers see. */
  view: UsageFold;
}

const USAGE_READ_CACHE_MAX = 64;
const usageReadCache = new Map<string, UsageReadState>();

function emptyFold(): UsageFold {
  return { usage: null, maxObservedInputTokens: 0, observedEffort: null };
}

function copyFold(fold: UsageFold): UsageFold {
  return { ...fold, usage: fold.usage ? { ...fold.usage } : null };
}

function summaryOf(fold: UsageFold): LatestAssistantUsage | null {
  return fold.usage ? { ...fold.usage, maxObservedInputTokens: fold.maxObservedInputTokens } : null;
}

/** Applies one JSONL line to the fold. Skips blank and malformed lines. */
function applyUsageLine(fold: UsageFold, line: string): void {
  if (!line.trim()) return;
  let entry: JsonlEntry;
  try {
    entry = JSON.parse(line.replace(/\r$/, '')) as JsonlEntry;
  } catch {
    return;
  }
  const seenEffort = observedEffortFromRecord(entry);
  if (seenEffort) fold.observedEffort = seenEffort;
  if (entry.type !== 'assistant' || !entry.message?.usage) return;
  const u = entry.message.usage;
  const input = u.input_tokens ?? 0;
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const cacheCreate = u.cache_creation_input_tokens ?? 0;
  // Track ceiling across the whole window so a one-off >200k turn flips
  // us to 1M-mode even if the latest turn dropped back down.
  const turnInput = input + cacheRead + cacheCreate;
  if (turnInput > fold.maxObservedInputTokens) fold.maxObservedInputTokens = turnInput;
  // Always replace — we want the *last* one in file order.
  fold.usage = {
    lastInputTokens: input,
    lastCacheReadTokens: cacheRead,
    lastCacheCreationTokens: cacheCreate,
    maxObservedInputTokens: fold.maxObservedInputTokens,
    lastModel: entry.message.model ?? null,
    lastTimestamp: entry.timestamp ?? null,
  };
}

function rememberUsageRead(sessionFile: string, state: UsageReadState): void {
  usageReadCache.delete(sessionFile);
  usageReadCache.set(sessionFile, state);
  if (usageReadCache.size > USAGE_READ_CACHE_MAX) {
    const firstKey = usageReadCache.keys().next().value;
    if (firstKey !== undefined) usageReadCache.delete(firstKey);
  }
}

/**
 * Applies the bytes in [start, end) to `fold`, in chunks of at most
 * MAX_READ_BYTES, carrying a partial line across chunk edges. Returns the
 * offset just after the last `\n` and the unterminated trailing bytes.
 */
async function foldRange(
  sessionFile: string,
  fold: UsageFold,
  start: number,
  end: number,
): Promise<{ scannedUpTo: number; trailing: Buffer }> {
  let scannedUpTo = start;
  let carry = Buffer.alloc(0);
  if (end <= start) return { scannedUpTo, trailing: carry };
  const fh = await open(sessionFile, 'r');
  try {
    let pos = start;
    while (pos < end) {
      const toRead = Math.min(end - pos, MAX_READ_BYTES);
      const chunk = Buffer.alloc(toRead);
      const { bytesRead } = await fh.read(chunk, 0, toRead, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      const data = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
      const lastNewline = data.lastIndexOf(0x0a);
      if (lastNewline === -1) {
        carry = Buffer.from(data);
        continue;
      }
      for (const line of data.toString('utf-8', 0, lastNewline).split('\n')) applyUsageLine(fold, line);
      scannedUpTo += lastNewline + 1;
      carry = Buffer.from(data.subarray(lastNewline + 1));
    }
  } finally {
    await fh.close();
  }
  return { scannedUpTo, trailing: carry };
}

export async function computeContextUsage(sessionFile: string, model: string | null): Promise<ContextUsage | null> {
  const capability = resolveContextCapability(model);
  if (!capability) return null;

  const fileStats = await stat(sessionFile);
  const { ino, size, mtimeMs } = fileStats;
  const cached = usageReadCache.get(sessionFile);
  if (cached && cached.ino === ino && cached.size === size && cached.mtimeMs === mtimeMs) {
    return buildContextUsage(capability, Math.max(0, size - cached.boundaryOffset), summaryOf(cached.view), cached.view.observedEffort);
  }

  const boundaryOffset = await findLastCompactBoundary(sessionFile);
  const resume = cached && cached.ino === ino && cached.boundaryOffset === boundaryOffset && size > cached.size;
  const fold = resume ? copyFold(cached.fold) : emptyFold();
  const start = resume ? cached.scannedUpTo : boundaryOffset;
  const { scannedUpTo, trailing } = await foldRange(sessionFile, fold, start, size);

  const view = copyFold(fold);
  if (trailing.length > 0) applyUsageLine(view, trailing.toString('utf-8'));
  rememberUsageRead(sessionFile, { ino, size, mtimeMs, boundaryOffset, scannedUpTo, fold, view });

  return buildContextUsage(capability, Math.max(0, size - boundaryOffset), summaryOf(view), view.observedEffort);
}

export function __resetContextUsageCacheForTests(): void {
  usageReadCache.clear();
  __resetCompactBoundaryCacheForTests();
}
