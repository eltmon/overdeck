/**
 * Cost Reconciler — Periodic catch-up sweep for cost tracking
 *
 * The live recording hook (PostToolUse and SubagentStop →
 * record-cost-event.js) records main and subagent transcripts in real time
 * (subagents since PAN-6221). The reconciler is the catch-up path: it recovers
 * events the hook missed through hook failures, process crashes or system
 * reboots, and older history, by sweeping ALL Claude transcript files and
 * importing any events not yet in SQLite.
 *
 * v2 Architecture: Scans ~/.claude/projects/ directly instead of going through
 * agent state.json files. This catches everything:
 * - Work agent sessions (from worktree workspaces)
 * - Planning agent sessions (from main project dirs)
 * - Specialist sessions (review, test, merge)
 * - Interactive/manual Claude sessions
 * - Subagent and workflow-agent sessions (PAN-6212), under each session's
 *   `subagents/agent-NAME.jsonl` and `subagents/workflows/RUN/agent-NAME.jsonl`,
 *   attributed to the parent session that launched them
 *
 * Each Claude transcript is streamed line by line (claude-transcript-file.ts),
 * never read into one whole-file string, so a transcript of any size can be
 * reconciled (PAN-6212).
 *
 * Key properties:
 * - Idempotent: dedup on request_id — safe to run any number of times
 * - Incremental: a per-file skip-cache verdict (mtime + size) skips an
 *   unchanged, already-fully-imported file
 * - Non-destructive: never deletes from SQLite, append-only
 * - Catches everything: scans all transcript files regardless of source
 */

import { readFileSync, existsSync, readdirSync, openSync, readSync, realpathSync, closeSync, statSync } from 'fs';
import { join, basename } from 'path';
import { homedir } from 'os';
import { constants as bufferConstants } from 'node:buffer';
import { Effect } from 'effect';
import { calculateCost, getPricing, type AIProvider, type TokenUsage } from '../cost.js';
import { CostDoorLive, CostWriter, type CostBatchResult, type CostEvent as OverdeckCostEvent } from '../overdeck/cost.js';
import { createCostWritePacer, type CostWritePacer } from '../overdeck/cost-batch.js';
import { findConversationForCostSession } from '../overdeck/conversations.js';
import type { IssueId } from '../overdeck/issues.js';
import { classifySessionBucket, type ConversationSessionLookup } from './attribution.js';
import type { CostEvent } from './events.js';
import {
  loadAllFileReconcileStates,
  recordFileReconcileStates,
  resolveIncrementalOffset,
  type FileReconcileState,
  type FileReconcileStateInput,
} from './skip-cache.js';
import { streamCompleteLines } from './transcript-line-stream.js';
import { readCursorPrefixHash, verifiedTailOffset } from './cursor-prefix.js';
import { getBackgroundAiDir } from '../paths.js';
import { readLaunchEfforts, readSessionIndexWithLegacy } from '../session-history.js';
import type { EffortLevel } from '@overdeck/contracts';
import { claudeProjectsRoot, encodeClaudeProjectDir, listClaudeSubagentTranscripts } from '../runtimes/storage/claude-code.js';
import { ACP_TRANSCRIPT_FILE } from '../runtimes/storage/acp.js';
import { CODEX_APPSERVER_EVENTS_FILE } from '../runtimes/storage/codex.js';
import { extractCostEvents, type ClaudeLineContext } from './claude-cost-lines.js';
import { gatewayCharge } from '../fleet/gateway-cost.js';
import { isLeftUnfinished, repliesStoredWithoutId, replyKey } from './reply-key.js';
import { reconcileClaudeTranscriptFile, type ClaudeTranscriptFileOutcome } from './claude-transcript-file.js';

// ============== Types ==============

export interface ReconcileResult {
  sessionsScanned: number;
  cacheSkipped: number;
  sessionsWithNewData: number;
  eventsImported: number;
  duplicatesSkipped: number;
  errors: Array<{ path: string; error: string }>;
  earliestEventTs: string | null;
  latestEventTs: string | null;
  /** Transcripts of Overdeck's own background calls, which are left out (PAN-7899). */
  ownCalls?: number;
  /** Which of the chosen sessions have a transcript. */
  sessionsFound?: string[];
}

export type PiCollectedEvent = { event: CostEvent; sourceFile: string };
export type PiCollectResult = {
  events: PiCollectedEvent[];
  verdicts: FileReconcileStateInput[];
  stats: { scanned: number; cacheSkipped: number; sessionsWithData: number };
  errors: Array<{ path: string; error: string }>;
};
export type PiCollectBatch = Pick<PiCollectResult, 'events' | 'verdicts'>;

export interface SessionMapping {
  agentId: string;
  issueId: string | null;
  sessionType: string;  // planning, implementation, review, test, merge
  effort?: EffortLevel;
  /** When the agent first registered the session; empty for an agent without an index (PAN-7830). */
  registeredAt?: string;
}

/**
 * Pi/oh-my-pi harness transcript entry (PAN-1935).
 *
 * Pi writes session transcripts to ~/.overdeck/agents/<id>/*.jsonl with a
 * different shape than Claude Code: top-level `type: 'message'` rows whose
 * `message.usage` uses short camelCase keys (`input`, `output`, `cacheRead`,
 * `cacheWrite`) — NOT the Anthropic `input_tokens`/`cache_read_input_tokens`
 * shape the Claude path expects. `message.provider` and `message.model` carry
 * the real routed provider/model (e.g. zai/glm-5.2); `message.responseId` is
 * the provider's unique response id, used for dedup.
 */
interface PiTranscriptEntry {
  type?: string;
  id?: string;
  timestamp?: string;
  message?: {
    role?: string;
    model?: string;
    provider?: string;
    responseId?: string;
    usage?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      totalTokens?: number;
      cost?: { total?: number; totalFromProvider?: boolean };
    };
    stopReason?: string;
  };
}

/**
 * Map a pi-reported provider string to the AIProvider union used by the pricing
 * layer. zai/kimi/minimax/mimo and anything unknown collapse to 'custom' (which
 * is how these providers are keyed in DEFAULT_PRICING).
 */
function piProviderToAiProvider(provider?: string): AIProvider {
  if (provider === 'anthropic') return 'anthropic';
  // openai-codex is Pi's ChatGPT-subscription route to OpenAI models (PAN-6056):
  // mapped to 'custom' it found no price row and every such event was skipped.
  if (provider === 'openai' || provider === 'openai-codex') return 'openai';
  if (provider === 'google') return 'google';
  return 'custom';
}

// ============== Path Helpers ==============

function getAgentsDir(): string {
  return join(process.env.HOME || homedir(), '.overdeck', 'agents');
}

function getClaudeProjectsDir(): string {
  return claudeProjectsRoot(process.env.HOME || homedir());
}

/**
 * Extract session UUID from a transcript filename.
 * e.g., "678c8d8d-cefe-45ca-bebc-bafe602aff93.jsonl" → "678c8d8d-cefe-45ca-bebc-bafe602aff93"
 */
function extractSessionId(filename: string): string {
  return basename(filename, '.jsonl');
}

export function resolveUnmappedSessionIssueId(
  input: { sessionId?: string | null; agentId?: string | null },
  lookup: ConversationSessionLookup = findConversationForCostSession,
): string {
  return classifySessionBucket(input, lookup);
}

/**
 * Decode a Claude projects directory name back to the original cwd path.
 * e.g., "-home-eltmon-Projects-krux-workspaces-feature-krux-4" → "/home/eltmon/Projects/krux/workspaces/feature-krux-4"
 */
function decodeClaudeDirName(dirName: string): string {
  // Strip leading dash, replace dashes with slashes, add leading slash
  // This is imperfect (directory names with dashes get mangled) but works for inference
  return '/' + dirName.replace(/^-/, '').replace(/-/g, '/');
}

// ============== Session-to-Agent Mapping ==============

/**
 * Build a reverse index: session UUID → agent context.
 * Sources:
 * 1. sessions.json files in agent directories (authoritative — written by heartbeat hook)
 * 2. Agent state.json for issue/workspace context
 */
export function buildSessionIndex(): Map<string, SessionMapping> {
  const index = new Map<string, SessionMapping>();
  const agentsDir = getAgentsDir();

  if (!existsSync(agentsDir)) return index;

  let entries: string[];
  try {
    entries = readdirSync(agentsDir);
  } catch {
    return index;
  }

  for (const agentDir of entries) {
    const agentPath = join(agentsDir, agentDir);

    const sessions = readSessionIndexWithLegacy(agentDir);
    const effortFor = readLaunchEfforts(agentDir);

    // Read state.json for issue/workspace context and role.
    const stateFile = join(agentPath, 'state.json');
    let issueId: string | null = inferIssueId(agentDir);
    let stateRole: string | undefined;
    if (existsSync(stateFile)) {
      try {
        const state = JSON.parse(readFileSync(stateFile, 'utf-8'));
        if (state.issueId) issueId = state.issueId;
        if (state.role) stateRole = state.role;
      } catch { /* use inferred */ }
    }

    // Determine session type: prefer state.json role, then infer from agent directory name
    let sessionType = stateRole || 'work';
    const reviewSubRole = agentDir.match(/-review-(security|correctness|performance|requirements)$/i)?.[1]?.toLowerCase();
    if (reviewSubRole) {
      sessionType = `review.${reviewSubRole}`;
    } else if (agentDir.startsWith('planning-')) {
      sessionType = 'planning';
    } else if (agentDir.includes('review')) {
      sessionType = 'review';
    } else if (agentDir.includes('test')) {
      sessionType = 'test';
    } else if (agentDir.includes('merge')) {
      sessionType = 'merge';
    }

    // Map each session UUID to this agent
    for (const { sessionId: sid, at } of sessions) {
      index.set(sid, {
        agentId: agentDir,
        issueId: issueId ?? resolveUnmappedSessionIssueId({ sessionId: sid, agentId: agentDir }),
        sessionType,
        effort: effortFor(sid),
        // The first of its entries, in whichever agent folder it is.
        registeredAt: [index.get(sid)?.registeredAt, at].filter(Boolean).sort()[0],
      });
    }
  }

  return index;
}

/**
 * Infer issue ID from a decoded path.
 * Looks for patterns like "feature-min-787", "feature/pan-208", etc.
 */
function inferIssueFromPath(decodedPath: string): string | null {
  const match = decodedPath.match(/(?:feature[-/])?(pan|min|aud|krux|cli)[-/](\d+)/i);
  if (match) {
    return `${match[1].toUpperCase()}-${match[2]}`;
  }
  return null;
}

/**
 * Infer issue ID from agent directory name.
 * e.g., 'agent-pan-105' → 'PAN-105', 'planning-min-663' → 'MIN-663'
 */
function inferIssueId(agentDir: string): string | null {
  const stripped = agentDir.replace(/^(agent|planning|specialist)-/, '');
  const match = stripped.match(/^(?:.*-)?(pan|min|aud|krux|cli)-(\d+)$/i);
  if (match) {
    return `${match[1].toUpperCase()}-${match[2]}`;
  }
  return null;
}

// ============== Transcript Processing ==============

export { extractCostEvents };

/**
 * Parse Pi/oh-my-pi transcript content and extract cost events (PAN-1935).
 *
 * Pi's `message.usage` uses short camelCase keys (`input`, `output`,
 * `cacheRead`, `cacheWrite`) and the real model/provider live on `message`
 * (not inferred from a Claude-style `model` field). Cost is always computed
 * from tokens × pricing because pi reports `cost.total = 0` for non-Anthropic
 * providers. Exported for unit testing.
 */
export function extractPiCostEvents(
  content: string,
  agentId: string,
  issueId: string,
  sessionType: string,
  sessionId: string,
): CostEvent[] {
  const events: CostEvent[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let entry: PiTranscriptEntry;
    try {
      entry = JSON.parse(line) as PiTranscriptEntry;
    } catch {
      continue;
    }
    if (entry.type !== 'message') continue;
    const usage = entry.message?.usage;
    if (!usage) continue;

    const inputTokens = usage.input ?? 0;
    const outputTokens = usage.output ?? 0;
    const cacheReadTokens = usage.cacheRead ?? 0;
    const cacheWriteTokens = usage.cacheWrite ?? 0;
    const gateway = gatewayCharge(entry.message?.provider, entry.message?.model || 'unknown', {
      input: inputTokens, output: outputTokens, cacheRead: cacheReadTokens, cacheWrite: cacheWriteTokens,
      cost: usage.cost, failed: entry.message?.stopReason === 'error',
    });
    if (gateway) {
      if (gateway === 'skip') continue;
      events.push({
        ts: entry.timestamp || new Date().toISOString(),
        type: 'cost',
        agentId,
        issueId,
        sessionType,
        provider: entry.message!.provider!,
        model: gateway.model,
        input: inputTokens,
        output: outputTokens,
        cacheRead: cacheReadTokens,
        cacheWrite: cacheWriteTokens,
        cost: gateway.cost,
        costBasis: gateway.basis,
        // Not the response id: nothing makes an arbitrary server's ids unique.
        requestId: entry.id ? `${sessionId}#${entry.id}` : undefined,
        sessionId,
        accountKey: 'unknown',
      });
      continue;
    }
    if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) continue;

    const model = entry.message?.model || 'unknown';
    const provider = piProviderToAiProvider(entry.message?.provider);
    // Strip any routing prefix (oai@/cx@/go@) for pricing lookup.
    const pricingModel = model.replace(/^(?:oai|cx|go)@/, '');
    const pricing = getPricing(provider, pricingModel);

    // PAN-6056: an unpriced model is recorded at $0 with a warning, as oh-my-pi does.
    const tokenUsage: TokenUsage = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cacheTTL: '5m' };
    const cost = pricing ? calculateCost(tokenUsage, pricing) : 0;
    // Prefer the provider response id for precise dedup; fall back to a
    // session-scoped synthetic id so re-runs are idempotent.
    const requestId = entry.message?.responseId ?? (entry.id ? `${sessionId}#${entry.id}` : undefined);
    const timestamp = entry.timestamp || new Date().toISOString();

    events.push({
      ts: timestamp,
      type: 'cost',
      agentId,
      issueId,
      sessionType,
      provider,
      model,
      input: inputTokens,
      output: outputTokens,
      cacheRead: cacheReadTokens,
      cacheWrite: cacheWriteTokens,
      cost,
      requestId,
      sessionId,
      // Pi's openai-codex provider runs on the Codex sign-in (PAN-6056).
      accountKey: entry.message?.provider === 'openai-codex' ? 'codex:native' : 'unknown',
      ...(pricing ? {} : { warnings: [{ type: 'unpriced-model' as const, provider, model, reason: 'unpriced-model' }] }),
    });
  }
  return events;
}

/** Agent-dir .jsonl files that are never pi transcripts; skipped without opening (PAN-6484). */
const NON_TRANSCRIPT_JSONL = new Set([
  'activity.jsonl', 'cost-events.jsonl', 'pending-events.jsonl', ACP_TRANSCRIPT_FILE, CODEX_APPSERVER_EVENTS_FILE,
]);

/**
 * Pi session transcripts in an agent dir. Pi transcripts begin with a
 * `{"type":"session","version":3,...}` header; we detect that and skip the
 * sibling non-transcripts (activity.jsonl, cost-events.jsonl, pending-events,
 * acp-session.jsonl, appserver-events.jsonl — `NON_TRANSCRIPT_JSONL`).
 * A file whose stored state matches its mtime and size is pushed without the
 * header read: only transcripts ever get a state row (PAN-6442).
 */
type TranscriptFileStat = { path: string; mtimeMs: number; size: number; ino: number };

function findPiTranscriptFiles(agentDir: string, known: Map<string, FileReconcileState>): TranscriptFileStat[] {
  let files: string[];
  try {
    files = readdirSync(agentDir).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return [];
  }
  const transcripts: TranscriptFileStat[] = [];
  for (const f of files) {
    if (NON_TRANSCRIPT_JSONL.has(f)) continue;
    const full = join(agentDir, f);
    try {
      const stat = statSync(full);
      const state = known.get(full);
      if (state && state.mtimeMs === stat.mtimeMs && state.size === stat.size) {
        transcripts.push({ path: full, mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino });
        continue;
      }
      const fd = openSync(full, 'r');
      const buf = Buffer.alloc(128);
      const bytesRead = readSync(fd, buf, 0, 128, 0);
      closeSync(fd);
      const head = buf.toString('utf-8', 0, bytesRead);
      if (/"type"\s*:\s*"session"/.test(head)) {
        transcripts.push({ path: full, mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino });
      }
    } catch {
      // skip unreadable
    }
  }
  return transcripts;
}

/**
 * Sweep pi session transcripts under the per-agent dirs (~/.overdeck/agents)
 * and import their cost events through the same Overdeck cost writer the Claude
 * path uses (PAN-1935).
 * Independent of the pi extension hook, so it captures cost even when the
 * extension emits null usage or the wrong model label.
 */
export async function collectPiCostEvents(opts: {
  maxEvents?: number;
  maxVerdicts?: number;
  onBatch?: (batch: PiCollectBatch) => Promise<void>;
  /** Only these agent directories; ~/.overdeck/agents is not listed (PAN-6484). */
  agentIds?: readonly string[];
} = {}): Promise<PiCollectResult> {
  const result: PiCollectResult = {
    events: [], verdicts: [], stats: { scanned: 0, cacheSkipped: 0, sessionsWithData: 0 }, errors: [],
  };
  const agentsDir = getAgentsDir();
  if (!existsSync(agentsDir)) return result;

  let agentDirs: string[];
  try {
    agentDirs = opts.agentIds ? [...opts.agentIds] : readdirSync(agentsDir);
  } catch {
    return result;
  }

  const known = loadAllFileReconcileStates();
  const candidates: Array<TranscriptFileStat & { agentDirName: string }> = [];
  for (const agentDirName of agentDirs) {
    candidates.push(...findPiTranscriptFiles(join(agentsDir, agentDirName), known).map(transcript => ({
      ...transcript, agentDirName,
    })));
  }

  candidates.sort((a, b) => a.path.localeCompare(b.path));
  const maxEvents = opts.maxEvents ?? Number.POSITIVE_INFINITY;
  const effortLookups = new Map<string, ReturnType<typeof readLaunchEfforts>>();
  const effortForAgent = (agentDirName: string): ReturnType<typeof readLaunchEfforts> => {
    let lookup = effortLookups.get(agentDirName);
    if (!lookup) {
      lookup = readLaunchEfforts(agentDirName);
      effortLookups.set(agentDirName, lookup);
    }
    return lookup;
  };
  const agentMeta = new Map<string, { issueId: string | null; sessionType: string }>();
  const metaForAgent = (agentDirName: string): { issueId: string | null; sessionType: string } => {
    let meta = agentMeta.get(agentDirName);
    if (meta) return meta;
    // state.json is authoritative; fall back to inference from the directory name.
    let issueId: string | null = inferIssueId(agentDirName);
    let sessionType = 'work';
    const stateFile = join(agentsDir, agentDirName, 'state.json');
    if (existsSync(stateFile)) {
      try {
        const st = JSON.parse(readFileSync(stateFile, 'utf-8')) as { issueId?: string; role?: string };
        if (st.issueId) issueId = st.issueId;
        if (st.role) sessionType = st.role;
      } catch {
        // use inferred
      }
    }
    if (agentDirName.startsWith('planning-')) sessionType = 'planning';
    meta = { issueId, sessionType };
    agentMeta.set(agentDirName, meta);
    return meta;
  };
  const maxVerdicts = opts.maxVerdicts ?? (opts.onBatch ? 100 : Number.POSITIVE_INFINITY);
  const flush = async () => {
    if (!opts.onBatch || (result.events.length === 0 && result.verdicts.length === 0)) return;
    const batch = { events: result.events, verdicts: result.verdicts };
    result.events = [];
    result.verdicts = [];
    await opts.onBatch(batch);
  };
  // PAN-6484: one worker→main round trip per batch, not one per changed file.
  const maybeFlush = async () => {
    if (result.events.length >= maxEvents || result.verdicts.length >= maxVerdicts) await flush();
  };
  for (const transcript of candidates) {
    const transcriptPath = transcript.path;
    const sessionId = basename(transcriptPath, '.jsonl');
    result.stats.scanned++;
    const prev = known.get(transcriptPath) ?? null;
    const plan = resolveIncrementalOffset(prev, transcript);
    if (plan.unchanged) {
      result.stats.cacheSkipped++;
      continue;
    }
    const meta = metaForAgent(transcript.agentDirName);
    const resolvedIssueId = meta.issueId ?? resolveUnmappedSessionIssueId({ sessionId, agentId: transcript.agentDirName });
    try {
      // PAN-6442: read only complete lines past the stored cursor; a trailing
      // partial line stays unread until a later sweep sees it completed.
      const lines: string[] = [];
      const startOffset = await verifiedTailOffset(transcriptPath, prev, plan.startOffset);
      const read = await streamCompleteLines(transcriptPath, (line) => { lines.push(line); }, {
        startOffset, endExclusive: transcript.size,
      });
      const events = extractPiCostEvents(lines.join('\n'), transcript.agentDirName, resolvedIssueId, meta.sessionType, sessionId);
      const cursor = {
        inode: transcript.ino,
        byteOffset: read.endOffset,
        prefixHash: await readCursorPrefixHash(transcriptPath, read.endOffset),
      };
      const effortFor = effortForAgent(transcript.agentDirName);
      for (const event of events) {
        const effort = effortFor(event.sessionId);
        if (effort) event.effort = effort;
      }
      if (events.length === 0) {
        result.verdicts.push({
          path: transcriptPath, mtimeMs: transcript.mtimeMs, size: transcript.size,
          verdict: prev?.verdict === 'imported' ? 'imported' : 'no-usage', ...cursor,
        });
        await maybeFlush();
        continue;
      }
      result.stats.sessionsWithData++;
      for (const event of events) {
        result.events.push({ event, sourceFile: `reconciler:${transcriptPath}` });
        if (result.events.length >= maxEvents) await flush();
      }
      result.verdicts.push({ path: transcriptPath, mtimeMs: transcript.mtimeMs, size: transcript.size, verdict: 'imported', ...cursor });
      await maybeFlush();
    } catch (err) {
      result.errors.push({
        path: transcriptPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  await flush();

  return result;
}

export async function reconcilePiTranscripts(opts: { pacer?: CostWritePacer } = {}): Promise<ReconcileResult> {
  const collected = await collectPiCostEvents();
  const result: ReconcileResult = {
    sessionsScanned: collected.stats.scanned, cacheSkipped: collected.stats.cacheSkipped,
    sessionsWithNewData: collected.stats.sessionsWithData, eventsImported: 0, duplicatesSkipped: 0,
    errors: collected.errors, earliestEventTs: null, latestEventTs: null,
  };
  const recorded = await recordCollectedCostEvents(collected.events, { pacer: opts.pacer });
  result.eventsImported += recorded.inserted;
  result.duplicatesSkipped += recorded.duplicates;
  mergeCoverage(result, recorded);
  recordFileReconcileStates(collected.verdicts);
  return result;
}

export function toOverdeckCostEvent(event: CostEvent, sourceFile: string): OverdeckCostEvent {
  return {
    ts: new Date(event.ts),
    issueId: event.issueId ? (event.issueId as IssueId) : null,
    agentId: event.agentId ?? null,
    sessionId: event.sessionId ?? null,
    sessionType: event.sessionType ?? null,
    provider: event.provider ?? null,
    model: event.model ?? null,
    input: event.input ?? 0,
    output: event.output ?? 0,
    cacheRead: event.cacheRead ?? 0,
    cacheWrite: event.cacheWrite ?? 0,
    cost: event.cost ?? 0,
    requestId: event.requestId ?? null,
    sourceFile,
    effort: event.effort ?? null,
    accountKey: event.accountKey ?? null,
    cacheWrite1h: event.cacheWrite1h ?? null,
    contextTokens: event.contextTokens ?? null,
    costBasis: event.costBasis ?? null,
    ...(event.correction ? { correction: event.correction, cacheWriteKnown: event.cacheWriteKnown } : {}),
    ...(event.warnings ? { warnings: event.warnings } : {}),
  };
}

/**
 * One CostWriter.recordAll call over one connection: the archive once per
 * 1,000-event chunk, then paced BEGIN IMMEDIATE transactions (PAN-6109).
 */
export async function recordOverdeckCostEvents(
  events: OverdeckCostEvent[],
  opts: { dryRun?: boolean; pacer?: CostWritePacer } = {},
): Promise<CostBatchResult> {
  return Effect.runPromise(
    CostWriter.use((writer) => writer.recordAll(events, { dryRun: opts.dryRun, pacer: opts.pacer })).pipe(
      Effect.provide(CostDoorLive),
    ),
  );
}

export async function recordCostEventsThroughOverdeck(
  events: CostEvent[],
  sourceFile: string,
  opts: { dryRun?: boolean; pacer?: CostWritePacer } = {},
): Promise<CostBatchResult> {
  return recordOverdeckCostEvents(events.map((event) => toOverdeckCostEvent(event, sourceFile)), opts);
}

export async function recordCollectedCostEvents(
  collected: PiCollectedEvent[],
  opts: { dryRun?: boolean; pacer?: CostWritePacer } = {},
): Promise<CostBatchResult> {
  return recordOverdeckCostEvents(collected.map(({ event, sourceFile }) => toOverdeckCostEvent(event, sourceFile)), opts);
}

function mergeCoverage(
  result: Pick<ReconcileResult, 'earliestEventTs' | 'latestEventTs'>,
  coverage: Pick<ReconcileResult, 'earliestEventTs' | 'latestEventTs'>,
): void {
  if (coverage.earliestEventTs != null && (result.earliestEventTs == null || coverage.earliestEventTs < result.earliestEventTs)) {
    result.earliestEventTs = coverage.earliestEventTs;
  }
  if (coverage.latestEventTs != null && (result.latestEventTs == null || coverage.latestEventTs > result.latestEventTs)) {
    result.latestEventTs = coverage.latestEventTs;
  }
}

/** The issue in the name of a folder below `~/.claude/projects`, or null. */
export const issueOfClaudeProjectDir = (dirName: string): string | null => inferIssueFromPath(decodeClaudeDirName(dirName));

/** Today's session-mapping fallbacks, evaluated only after a skip-cache miss. */
export function claudeSessionContext(
  sessionIndex: Map<string, SessionMapping>,
  sessionId: string,
  pathIssueId: string | null,
  fallbackAgentId: string,
): ClaudeLineContext {
  const mapping = sessionIndex.get(sessionId);
  const agentId = mapping?.agentId || fallbackAgentId;
  const issueId = mapping?.issueId || pathIssueId || resolveUnmappedSessionIssueId({ sessionId, agentId });
  return { agentId, issueId, sessionType: mapping?.sessionType || 'implementation', sessionId, launchEffort: mapping?.effort };
}

/**
 * Counts each batch into `result` as soon as its record() returns (FR-12). Leaves out a reply that the session already
 * has in a row without an id, which no id in the transcript can match (PAN-7848). `leftOut` has the ids of these replies
 * for the whole run: another line can have other counts, and the transcript of a fork repeats the replies of its parent.
 */
function recordInto(
  result: ReconcileResult, leftOut: Set<string>, transcriptPath: string, sessionId: string, dryRun: boolean | undefined, pacer: CostWritePacer,
) {
  let storedWithoutId: ReadonlySet<string> | undefined;
  return async (events: CostEvent[]): Promise<CostBatchResult> => {
    const stored = storedWithoutId ??= repliesStoredWithoutId(sessionId);
    const others = events.filter((event) => {
      const isStored = stored.has(replyKey(event.model, [event.input, event.output, event.cacheRead, event.cacheWrite]));
      if (isStored && event.requestId) leftOut.add(event.requestId);
      return !isStored && !(event.requestId && leftOut.has(event.requestId));
    });
    const recorded = await recordCostEventsThroughOverdeck(others, `reconciler:${transcriptPath}`, { dryRun, pacer });
    result.eventsImported += recorded.inserted;
    result.duplicatesSkipped += recorded.duplicates + events.length - others.length;
    mergeCoverage(result, recorded);
    return recorded;
  };
}

function applyFileOutcome(result: ReconcileResult, transcriptPath: string, outcome: ClaudeTranscriptFileOutcome): void {
  if (outcome.cacheSkipped) {
    result.cacheSkipped++;
    return;
  }
  if (outcome.extracted > 0) result.sessionsWithNewData++;
  if (outcome.oversizedLines > 0) {
    result.errors.push({
      path: transcriptPath,
      error: `skipped ${outcome.oversizedLines} transcript line(s) longer than ${bufferConstants.MAX_STRING_LENGTH} bytes`,
    });
  }
}

/**
 * The folders of `~/.claude/projects` with the transcripts of Overdeck's own background calls. runBackgroundAi records each
 * call itself, as one entry without a session id, so nothing in the transcript can say that it is recorded (PAN-7899).
 * Claude Code names a folder after the real path.
 */
function backgroundCallFolders(): ReadonlySet<string> {
  const dir = getBackgroundAiDir();
  const real = existsSync(dir) ? realpathSync(dir) : dir;
  return new Set([dir, real].map(encodeClaudeProjectDir));
}

/**
 * Catch-up sweep of Claude transcripts into the cost store. Per-file errors are
 * reported in `result.errors`; it rejects only on a catastrophic failure (for
 * example, the SQLite open failing).
 */
export async function reconcile(
  opts: {
    dryRun?: boolean; includePi?: boolean; pacer?: CostWritePacer;
    /** Only these sessions and their subagents, from the start of their transcripts. */
    sessions?: readonly string[];
  } = {},
): Promise<ReconcileResult> {
  // One pacer per run, so lock-hold time and dry-run dedup keys span transcripts.
  const pacer = opts.pacer ?? createCostWritePacer();
  const leftOut = new Set<string>();
  const chosen = opts.sessions && new Set(opts.sessions);
  const ownFolders = backgroundCallFolders();
  const result: ReconcileResult & { ownCalls: number; sessionsFound: string[] } = {
    ownCalls: 0,
    sessionsFound: [],
    sessionsScanned: 0,
    cacheSkipped: 0,
    sessionsWithNewData: 0,
    eventsImported: 0,
    duplicatesSkipped: 0,
    errors: [],
    earliestEventTs: null,
    latestEventTs: null,
  };

  const claudeProjectsDir = getClaudeProjectsDir();
  if (!existsSync(claudeProjectsDir)) return result;

  // Build reverse index: session UUID → (agentId, issueId, sessionType)
  const sessionIndex = buildSessionIndex();

  // Scan all Claude project directories
  let projectDirs: string[];
  try {
    projectDirs = readdirSync(claudeProjectsDir);
  } catch {
    return result;
  }

  for (const dirName of projectDirs) {
    const projectDir = join(claudeProjectsDir, dirName);

    // Infer issue ID from the directory name (decoded path)
    const pathIssueId = issueOfClaudeProjectDir(dirName);

    // Find all transcript JSONL files (top-level)
    let files: string[];
    try {
      files = readdirSync(projectDir).filter(f => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    if (ownFolders.has(dirName)) {
      result.ownCalls += files.length;
      continue;
    }

    // Process each transcript file
    for (const file of files) {
      const sessionId = extractSessionId(file);
      if (chosen && !chosen.has(sessionId)) continue;
      result.sessionsFound.push(...(chosen ? [sessionId] : []));
      const transcriptPath = join(projectDir, file);
      result.sessionsScanned++;

      try {
        const outcome = await reconcileClaudeTranscriptFile(
          transcriptPath,
          () => ({ ...claudeSessionContext(sessionIndex, sessionId, pathIssueId, 'unattributed'), messageIdFallback: 'main' }),
          { dryRun: opts.dryRun, fromStart: chosen !== undefined, record: recordInto(result, leftOut, transcriptPath, sessionId, opts.dryRun, pacer),
            ...(isLeftUnfinished(transcriptPath) ? { stateKey: `message-id:${transcriptPath}` } : {}) },
        );
        applyFileOutcome(result, transcriptPath, outcome);
      } catch (err) {
        result.errors.push({
          path: transcriptPath,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Also check subagent and workflow-agent transcripts under <session>/subagents/
    const listing = listClaudeSubagentTranscripts(projectDir);
    result.errors.push(...listing.errors);
    for (const sub of listing.transcripts) {
      if (chosen && !chosen.has(sub.parentSessionId)) continue;
      result.sessionsScanned++;
      try {
        const outcome = await reconcileClaudeTranscriptFile(
          sub.path,
          () => ({ ...claudeSessionContext(sessionIndex, sub.parentSessionId, pathIssueId, 'unattributed-subagent'), messageIdFallback: true }),
          { dryRun: opts.dryRun, fromStart: chosen !== undefined, record: recordInto(result, leftOut, sub.path, sub.parentSessionId, opts.dryRun, pacer) },
        );
        applyFileOutcome(result, sub.path, outcome);
      } catch (err) {
        result.errors.push({ path: sub.path, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  // PAN-1935: also sweep pi/oh-my-pi harness transcripts under
  // ~/.overdeck/agents/*/ (the Claude scan above only covers ~/.claude/projects).
  if (!chosen && (opts.includePi ?? true)) {
    const piResult = await reconcilePiTranscripts({ pacer });
    result.sessionsScanned += piResult.sessionsScanned;
    result.cacheSkipped += piResult.cacheSkipped;
    result.sessionsWithNewData += piResult.sessionsWithNewData;
    result.eventsImported += piResult.eventsImported;
    result.duplicatesSkipped += piResult.duplicatesSkipped;
    result.errors.push(...piResult.errors);
    mergeCoverage(result, piResult);
  }

  return result;
}
