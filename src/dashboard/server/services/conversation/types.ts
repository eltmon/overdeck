import type { ChatMessage, CompactBoundary, EffortLevel, ProposedPlan, ToolPicture, WorkLogEntry } from '@overdeck/contracts';
import type { ClaudeUsage } from '../../../../lib/costs/claude-usage.js';

/** The most recent compaction summary record encountered while parsing a transcript. */
export interface CompactSummaryRecord {
  text: string;
  sequence: number;
  uuid?: string;
  timestamp?: string;
}

/** PAN-5211: byte offset and byte length of one JSONL line on disk (before scrubbing). */
export interface RecordLocation {
  readonly offset: number;
  readonly length: number;
}

/** A tool_result whose tool_use has not been read yet. */
export interface UnresolvedToolResult {
  resultText?: string;
  isError: boolean;
  rawContent: unknown;
  pictures?: ToolPicture[];
}

export interface ParseResult {
  /** Worker-local accumulator generation; changes when a transcript is rebuilt. */
  transcriptGeneration?: number;
  messages: ChatMessage[];
  workLog: WorkLogEntry[];
  /** Byte offset after the last parsed line — pass back for incremental reads. */
  byteOffset: number;
  /** True when the last assistant message has no completedAt and file was modified recently. */
  streaming: boolean;
  /** Durable completion boundary for the current turn, when the transcript provides one. */
  lastTurnCompletedAt?: string;
  /** Total estimated cost in USD computed from assistant message usage data (cache-discount aware). */
  totalCost: number;
  /** Total token throughput (input + output + cache read + cache write) across assistant messages. */
  totalTokens: number;
  /** Last assistant usage observed after the active compact boundary. */
  latestAssistantUsage: LatestAssistantUsage | null;
  /** PAN-4255: latest effort seen in the transcript (assistant `effort` or an /effort confirmation). Survives compaction. */
  observedEffort: EffortLevel | null;
  /** Byte offset of the active compact boundary used for context-window usage. */
  contextBoundaryOffset: number;
  /** Bytes from the active compact boundary through EOF. */
  contextActiveBytes: number;
  /** Unpaired tool_use entries waiting for tool_result (persist across incremental calls). */
  pendingToolUse: Map<string, WorkLogEntry>;
  /** Pre-arrived tool_result entries waiting for tool_use (persist across incremental calls). */
  unresolvedResults: Map<string, UnresolvedToolResult>;
  /** Last sequence number assigned (persist across incremental calls). */
  lastSequence: number;
  /** File modification time in ms from the stat call made during parsing. */
  mtimeMs: number;
  /** Active proposed plan (ExitPlanMode with no matching tool_result yet). */
  proposedPlan?: ProposedPlan;
  /** ExitPlanMode tool_use IDs (persist across incremental calls). */
  planToolUseIds?: Set<string>;
  /** Compact boundary markers detected in the JSONL. */
  compactBoundaries?: CompactBoundary[];
  /** Current permission mode (plan/default/bypassPermissions/acceptEdits). */
  permissionMode?: string;
  /** Map assistant message ID → file paths touched by file-modifying tool_use calls. */
  fileEditsByAssistantId?: Map<string, Array<{ tool: string; filePath: string }>>;
  /** ID of the current pendingAssistant message (carried across incremental parses for file-edit tracking). */
  pendingAssistantId?: string;
  /** Orphaned tool_use entry UUIDs awaiting re-keying (carried across incremental parses). */
  orphanToolUseIds?: Set<string>;
  /**
   * Request/message IDs whose usage has already been counted into totalCost/totalTokens.
   * Claude Code writes one API response across several JSONL lines (text block, tool_use
   * block, …) that each repeat the same `usage`; counting every line double-counts cost.
   * Carried across incremental parses so a response split across read boundaries is counted once.
   */
  countedUsageIds?: Set<string>;
  /** Most recent compaction summary record encountered while parsing (see CompactSummaryRecord). */
  latestCompactSummary?: CompactSummaryRecord;
  /** PAN-5211: byte offset of the oldest record this result holds; > 0 means older history is only on disk. */
  historyStartOffset?: number;
  /** PAN-7155: `'claude'` when this result is a bounded Claude parse, so older rows are read with the Claude parser. */
  historyFormat?: 'claude';
  /** PAN-7155: byte offset the parse started at; > 0 means `totalCost` and `totalTokens` miss the records before it. */
  parsedFromOffset?: number;
  /** PAN-5211: byte location of each kept Codex tool result's record; server-internal. */
  toolResultLocations?: ReadonlyMap<string, RecordLocation>;
}

/** State carried across incremental parseConversationMessages calls. */
export interface ParseState {
  pendingToolUse: Map<string, WorkLogEntry>;
  unresolvedResults: Map<string, UnresolvedToolResult>;
  lastSequence: number;
  planToolUseIds?: Set<string>;
  proposedPlan?: ProposedPlan;
  /** Latest assistant usage observed after the active compact boundary. */
  latestAssistantUsage?: LatestAssistantUsage | null;
  /** Latest effort observed in the transcript (PAN-4255); not reset at a compact boundary. */
  observedEffort?: EffortLevel | null;
  /** Byte offset of the active compact boundary used for context-window usage. */
  contextBoundaryOffset?: number;
  /** Current permission mode (plan/default/bypassPermissions/acceptEdits). */
  permissionMode?: string;
  /** Map assistant message ID → file paths touched by file-modifying tool_use calls in that turn. */
  fileEditsByAssistantId?: Map<string, Array<{ tool: string; filePath: string }>>;
  /** ID of the current pendingAssistant message (carried across incremental parses for file-edit tracking). */
  pendingAssistantId?: string;
  /** Orphaned tool_use entry UUIDs awaiting re-keying (carried across incremental parses). */
  orphanToolUseIds?: Set<string>;
  /** Request/message IDs already counted into cost/tokens (see ParseResult.countedUsageIds). */
  countedUsageIds?: Set<string>;
  /** Most recent compaction summary record encountered while parsing (see ParseResult.latestCompactSummary). */
  latestCompactSummary?: CompactSummaryRecord;
}

export interface ConversationActivitySummary {
  /** PAN-6479: id of the newest message the source saw, or null. The summary never carries messages. */
  lastMessageId: string | null;
  /** PAN-6479: messages the source saw (Codex: in its tail window only). */
  messageCount: number;
  streaming: boolean;
  isWorking: boolean;
  /**
   * PAN-5853: the transcript affirmatively shows the last turn ended — never inferred
   * from staleness. False while a turn is open, however old the file is.
   */
  turnEnded: boolean;
  /**
   * PAN-8540: when that turn ended, in epoch ms. Only for Claude Code's transcript, whose last message has a time of
   * its end only after a final `stop_reason`; else null. Other programs write whole messages in the middle of a turn.
   */
  turnEndedAtMs: number | null;
  /** Tool name of the most recently pending tool call, if any (e.g. "Bash", "Read"). */
  currentTool: string | null;
  /** Transcript mtime when an ACP turn has remained open without activity past the stall threshold. */
  stalledSince?: string;
}

/** Maximum bytes to read in a single incremental chunk (10 MB). */
export const MAX_READ_BYTES = 10 * 1024 * 1024;
export const MAX_FALLBACK_BYTES = 5 * 1024 * 1024;

/** With `iterations` and `cache_creation` (PAN-7459): the request's steps, its advisor calls and how long cache writes live. */
export type JsonlUsage = ClaudeUsage;

export interface JsonlEntry {
  type?: string;
  role?: string;
  message?: {
    id?: string;
    role?: string;
    content?: unknown[] | string;
    model?: string;
    stop_reason?: string | null;
    usage?: JsonlUsage;
  };
  timestamp?: string;
  sessionId?: string;
  uuid?: string;
  /** Claude Code per-API-request id. Stable across the multiple JSONL lines of one response. */
  requestId?: string;
  /** True on the user entry carrying a compaction summary written after a compact_boundary. */
  isCompactSummary?: boolean;
  /** Set on a record Claude Code wrote for a scheduled /loop or cron fire (PAN-5690). */
  scheduledTaskId?: string;
  /** True on a record Claude Code wrote itself. */
  isMeta?: boolean;
  /** True on a record of a subagent. */
  isSidechain?: boolean;
  /** Where the prompt came from; `kind` is `human` for a typed one. */
  origin?: unknown;
  promptSource?: string;
  /** What the tool returned to Claude Code itself; its shape differs per tool. */
  toolUseResult?: unknown;
}

export interface ContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

export interface LatestAssistantUsage {
  lastInputTokens: number;
  lastCacheReadTokens: number;
  lastCacheCreationTokens: number;
  maxObservedInputTokens: number;
  lastModel: string | null;
  lastTimestamp: string | null;
}
