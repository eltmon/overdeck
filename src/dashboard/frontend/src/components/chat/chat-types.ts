// Local type definitions for PAN-451 chat components.
// These mirror the Effect Schema types in packages/contracts/src/rpc.ts but are
// plain TypeScript interfaces so the frontend can use them without resolving
// through the workspace's contracts package symlink.

import type { ComposerCommandResult } from '@overdeck/contracts';

/** PAN-4641: a server-held message and the limit state it waits on (client hook: scheduledMessages.ts). */
export type ScheduledMessageStatus = 'pending' | 'sending' | 'sent' | 'delivered' | 'failed' | 'unknown';

/** Mirrors `ScheduledMessage` in src/lib/overdeck/conversation-scheduled-messages.ts. */
export interface ScheduledMessage {
  id: number;
  conversationName: string;
  text: string;
  status: ScheduledMessageStatus;
  notBefore: string;
  resetSource: 'quota-limits' | 'rollout-rate-limits' | 'message-text' | 'fallback' | /** PAN-8169: waits for its conversation to start. */ 'start' | null;
  limitWindow: string | null;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  sentAt: string | null;
  deliveredAt: string | null;
}

/** PAN-7143: where a new conversation's first message stands while the transcript does not have it yet. */
export type FirstMessageStatus = 'starting' | 'waiting' | 'unsent' | 'failed' | 'missing';

/** Mirrors `ConversationLimitState` in src/lib/overdeck/conversation-usage-limit.ts. */
export interface ConversationLimitState {
  limited: boolean;
  resetsAt: string | null;
  window: string | null;
  source: 'quota-limits' | 'rollout-rate-limits' | 'message-text' | null;
  errorAt: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  turnId?: string;
  createdAt: string;
  completedAt?: string;
  streaming?: boolean;
  sequence?: number;
  /** True on a user row that is a self-contained completed local command (e.g. a
   * Claude Code built-in slash command like `/effort high`) rather than an open
   * prompt — working-state heuristics must not treat it as an in-flight turn
   * (PAN-5690 review: D4 amendment). */
  localCommand?: boolean;
  /** PAN-8319: no answer of the AI, but what the provider said when it refused the request. */
  apiError?: boolean;
  /** PAN-7204: who put a user row into the transcript; absent from an older server. */
  kind?: 'typed' | 'agent' | 'system' | 'handoff';
  /** PAN-7204: the recorded sender of an `agent` row; absent when nobody recorded it. */
  senderName?: string;
  acknowledged?: boolean;
  /** Local send identity and transcript reconciliation metadata. */
  clientMessageId?: string;
  echoBaselineIds?: string[];
  deliveryState?: 'pending' | 'accepted' | 'unknown' | 'subagent' | 'held' | 'held-offline' | 'scheduled' | 'first-message';
  /** When deliveryState is 'held': epoch ms the server refused the paste because a
   * permission prompt was up (PAN-4278). Release waits for a newer feed read. */
  heldAt?: number;
  /** PAN-5237: 'queued' until the POST starts (markSendStarted), then 'in-flight'. */
  sendPhase?: 'queued' | 'in-flight';
  /** PAN-7275: the server has the message and will deliver it. */
  received?: boolean;
  /** PAN-5237: which endpoint the in-flight POST uses; 'agent' sends are not server-cancellable. */
  sendRoute?: 'conversation' | 'agent';
  /** PAN-5237: a cancel in progress, refused after delivery, or not confirmed. */
  cancelState?: 'cancelling' | 'too-late' | 'unconfirmed';
  /** Set when deliveryState is 'subagent': the message routed into this running
   * subagent instead of the main conversation (PAN-4247). */
  deliveredToSubagent?: { agentId: string; description: string };
  /** Set when deliveryState is 'scheduled': the server-held message (PAN-4641). */
  scheduled?: ScheduledMessage;
  /** PAN-7143: set when deliveryState is 'first-message': the browser's copy, shown until the transcript has it. */
  firstMessage?: { conversationName: string; status: FirstMessageStatus };
  /** Local-only structured result for a dashboard-intercepted `/pan` command. */
  commandResult?: ComposerCommandResult;
  /** Exact command text that produced commandResult, used for confirmations. */
  commandText?: string;
  /** Which human sent a shared prompt (Shared Sessions viewer timeline, PAN-4476). */
  author?: { login: string; avatarUrl: string };
}

/** A user message or portable command whose send POST failed — held in the retry outbox. */
export interface FailedMessage {
  id: string;
  text: string;
  createdAt: string;
  kind: 'command' | 'prompt';
  /** Server/transport reason captured at failure time, rendered inline in the bubble. */
  error?: string;
  /** False for deterministic rejections (most 4xx) where an identical retry cannot succeed. */
  retryable?: boolean;
  clientMessageId?: string;
  echoBaselineIds?: string[];
  deliveryUnknown?: boolean;
  deliverAs?: 'steer' | 'follow_up';
  /** True for an accepted bubble moved to the outbox after staying unmatched too long (PAN-4247). */
  notFoundInTranscript?: boolean;
  /** Server failure code, e.g. 'not-delivered' when the terminal refused the message (PAN-4278). */
  code?: string;
  /** Submitted while the server was unreachable: never POSTed, sent on reconnect (PAN-4279). */
  heldOffline?: boolean;
}

/** PAN-7375: one picture inside a tool result; the picture route serves its data. */
export interface ToolPicture {
  mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  bytes?: number;
  /** Original size in pixels, when the transcript names it. */
  width?: number;
  height?: number;
}

export interface WorkLogEntry {
  id: string;
  createdAt: string;
  label: string;
  detail?: string;
  /** Tool result output (populated when tool_result is received). */
  result?: string;
  command?: string;
  changedFiles?: readonly string[];
  tone: 'thinking' | 'tool' | 'info' | 'error';
  toolTitle?: string;
  /** Raw tool_use input dict — drives per-tool expanded rendering (PAN-1459). */
  toolInput?: Record<string, unknown>;
  sequence?: number;
  /** PAN-4558: UTF-8 byte length of a `result` the wire projection removed. */
  resultBytes?: number;
  /** PAN-4558: the wire projection removed or cut a tool body; fetch the full entry on expand. */
  bodyOmitted?: boolean;
  /** PAN-7375: the pictures in the tool result, in order; absent when there are none. */
  pictures?: readonly ToolPicture[];
}

/** PAN-4558: where a windowed response or page sits in the whole transcript. */
export interface ConversationWindow {
  cursor: string | null;
  hasOlder: boolean;
  transcript?: string;
  /** PAN-5211: the server holds only the newest records; older pages load from the transcript on disk. */
  bounded?: boolean;
}

/** A human-origin message read from a subagent's own sidechain transcript (PAN-4247). */
export interface SubagentHumanInput {
  id: string;
  text: string;
  createdAt: string;
}

export interface SubagentSummary {
  agentId: string;
  agentType: string;
  description: string;
  toolUseId: string;
  spawnDepth: number;
  status: 'running' | 'done';
  /** True for a background subagent, launched with `requestShape: "background"` (PAN-4247). */
  background?: boolean;
  /** Recent human-origin sidechain inputs, most useful when a message routed into this subagent instead of the main conversation (PAN-4247). */
  humanInputs?: SubagentHumanInput[];
}

/** PAN-6386: a Bash command Claude Code moved to the background, with its output tail. */
export interface BackgroundTaskOutput {
  /** The Bash `tool_use.id`; equals the work-log entry id. */
  toolUseId: string;
  /** Claude Code's background task id, e.g. `bew3zbuio`. */
  taskId: string;
  status: 'running' | 'completed' | 'failed' | 'killed' | 'unknown';
  /** ISO timestamp of the launch record. */
  launchedAt?: string;
  exitCode?: number;
  /** Last lines of the output file: ANSI removed, carriage returns applied, ≤ 40 lines, ≤ 4096 bytes. */
  tail: string;
  /** Output file size in bytes. 0 while a buffering pipe holds the output. */
  outputBytes: number;
  /** Output exists before the first line of `tail`. */
  truncated: boolean;
  /** Why no output was read: the transcript path failed the path rule, or the file is gone. */
  unavailable?: 'outside-session' | 'missing';
}

export interface ProposedPlan {
  id: string;
  plan: string;
  planFilePath?: string;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  resolvedAt?: string;
}

export interface CompactBoundary {
  id: string;
  timestamp: string;
  trigger?: string;
  preTokens?: number;
  model?: string;
}

export interface ContextUsage {
  activeBytes: number;
  estimatedTokens: number;
  contextWindow: number;
  percentUsed: number;
  /** Last assistant turn's `usage.input_tokens`. Optional — older payloads omit it. */
  lastInputTokens?: number;
  /** Last assistant turn's `usage.cache_read_input_tokens`. */
  lastCacheReadTokens?: number;
  /** Last assistant turn's `usage.cache_creation_input_tokens`. */
  lastCacheCreationTokens?: number;
  /** Max input+cache observed since the last compact boundary — triggers 1M-context auto-detection. */
  maxObservedInputTokens?: number;
  /** Model the last assistant turn ran under, from JSONL. May differ from the conversation's stored `model`. */
  lastModel?: string | null;
  /** PAN-4255: effort observed in the transcript (assistant `effort` or an /effort confirmation). Claude Code only. */
  lastEffort?: string | null;
  /** ISO timestamp of the last assistant turn. */
  lastTurnAt?: string | null;
}

export type ConversationEvent =
  | { kind: 'messages'; messages: ChatMessage[]; workLog: WorkLogEntry[]; streaming: boolean; snapshot?: boolean; reset?: boolean; metadataSnapshot?: boolean; totalCost?: number; proposedPlan?: ProposedPlan; compactBoundaries?: CompactBoundary[]; contextUsage?: ContextUsage | null; window?: ConversationWindow }
  | { kind: 'discovering' }
  | { kind: 'subagents'; subagents: SubagentSummary[] }
  | { kind: 'backgroundTasks'; tasks: BackgroundTaskOutput[] };

// ─── Turn Diff Types ─────────────────────────────────────────────────────────
// Mirror T3Code's types from apps/web/src/types.ts

export interface TurnDiffFileChange {
  path: string;
  kind?: string;
  additions?: number;
  deletions?: number;
}

export interface TurnDiffSummary {
  turnId: string;
  completedAt: string;
  status?: string;
  files: TurnDiffFileChange[];
  /** PAN-6483: the file count before `files` was capped at 50; set only when capped. */
  totalFiles?: number;
  /** PAN-6483: true when `files` is cut; the Diff panel fetches the full list. */
  filesTruncated?: boolean;
  checkpointRef?: string;
  assistantMessageId?: string;
  checkpointTurnCount?: number;
}
