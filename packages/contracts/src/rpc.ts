import { Schema } from "effect"
import * as Rpc from "effect/rpc/Rpc"
import * as RpcGroup from "effect/rpc/RpcGroup"
import { DomainEvent } from "./events"
import {
  AgentStatus,
  ConversationCostSummary,
  ConversationFilter,
  DashboardSnapshot,
  DiscoveredSessionSnapshot,
  IssueId,
  ScanResult,
  SequenceNumber,
  SessionNodePresence,
  SessionsFeedFacetsSnapshot,
  SessionsFeedRowSnapshot,
} from "./types"
import { BrowserIdSchema, EditorIdSchema, OpenInBrowserInput, OpenInEditorInput } from "./editor"
import { EffortLevelSchema } from "./effort"
import { UiCommand } from "./ui-commands"
import { TokenRateSnapshot } from "./token-rate"
import {
  ExplorerBeginEditInput,
  ExplorerBeginEditResult,
  ExplorerCodeLinkInput,
  ExplorerCodeLinkResult,
  ExplorerCopyInput,
  ExplorerCreateInput,
  ExplorerDeleteInput,
  ExplorerDeleteResult,
  ExplorerEntryResult,
  ExplorerGitStageInput,
  ExplorerGitStageResult,
  ExplorerGitStatusInput,
  ExplorerGitStatusResult,
  ExplorerListDirInput,
  ExplorerListDirResult,
  ExplorerReadFileInput,
  ExplorerReadFileResult,
  ExplorerRenameInput,
  ExplorerRestoreInput,
  ExplorerRestoreResult,
  ExplorerSearchContentInput,
  ExplorerSearchContentResult,
  ExplorerSearchFilesInput,
  ExplorerSearchFilesResult,
  ExplorerWatchBatch,
  ExplorerWatchInput,
  ExplorerWriteFileInput,
  ExplorerWriteFileResult,
} from "./explorer"
import { WikiIndexInput, WikiIndexResult, WikiRootsInput, WikiRootsResult } from "./wiki"
import { ConversationMessageUpdate, SendConversationMessageInput, SendConversationMessageResult } from "./conversation-send"
import { SubscribeTimelapseLiveInput, TimelapseLiveBatch } from "./timelapse"

// ─── RPC method names ─────────────────────────────────────────────────────────

export const WS_METHODS = {
  // Conversations (PAN-457)
  scanConversations: "pan.scanConversations",
  searchConversations: "pan.searchConversations",
  listDiscoveredSessions: "pan.listDiscoveredSessions",
  listSessionsFeed: "pan.listSessionsFeed",
  getSessionsFeedFacets: "pan.getSessionsFeedFacets",
  getDiscoveredSession: "pan.getDiscoveredSession",
  enrichSessions: "pan.enrichSessions",
  embedSessions: "pan.embedSessions",
  getConversationCost: "pan.getConversationCost",
  getConversationCostByWorkspace: "pan.getConversationCostByWorkspace",
  getConversationStats: "pan.getConversationStats",

  // Streaming subscriptions
  subscribeDomainEvents: "pan.subscribeDomainEvents",
  subscribeIssueEvents: "pan.subscribeIssueEvents",
  subscribeTerminal: "pan.subscribeTerminal",
  subscribeAgentOutput: "pan.subscribeAgentOutput",
  subscribeConversationMessages: "pan.subscribeConversationMessages",
  subscribeProjectSessionTree: "pan.subscribeProjectSessionTree",
  subscribeUiCommands: "pan.subscribeUiCommands",
  subscribeTokenRate: "pan.subscribeTokenRate",
  subscribePageStatus: "pan.subscribePageStatus",

  // Snapshot / replay
  getSnapshot: "pan.getSnapshot",
  replayEvents: "pan.replayEvents",

  // Workspace detail (batched)
  readWorkspaceFile: "pan.readWorkspaceFile",

  // Absolute-path markdown file door (PAN-3260) — read/write a single
  // allowlisted markdown file by absolute path, independent of issueId.
  readFileAtPath: "pan.readFileAtPath",
  writeFileAtPath: "pan.writeFileAtPath",

  // File-path existence (PAN-1457) — used by MarkdownFileLink to decide
  // whether a path candidate in chat markdown should render as a chip.
  resolveFilePathExists: "pan.resolveFilePathExists",

  // File explorer (PAN-5183)
  explorerListDir: "pan.explorerListDir",
  explorerReadFile: "pan.explorerReadFile",
  explorerWriteFile: "pan.explorerWriteFile",
  explorerCreate: "pan.explorerCreate",
  explorerRename: "pan.explorerRename",
  explorerCopy: "pan.explorerCopy",
  explorerDelete: "pan.explorerDelete",
  explorerRestore: "pan.explorerRestore",
  explorerGitStatus: "pan.explorerGitStatus",
  explorerGitStage: "pan.explorerGitStage",
  explorerSearchFiles: "pan.explorerSearchFiles",
  explorerSearchContent: "pan.explorerSearchContent",
  explorerWatch: "pan.explorerWatch",
  explorerBeginEdit: "pan.explorerBeginEdit",
  // Portable code link for a file or folder (PAN-6657)
  explorerCodeLink: "pan.explorerCodeLink",

  // Codebase timelapse live mode (PAN-6669)
  subscribeTimelapseLive: "pan.subscribeTimelapseLive",

  // Wiki browse (PAN-6388)
  wikiRoots: "pan.wikiRoots",
  wikiIndex: "pan.wikiIndex",

  // Terminal control
  terminalOpen: "pan.terminalOpen",
  terminalWrite: "pan.terminalWrite",
  terminalResize: "pan.terminalResize",
  terminalClose: "pan.terminalClose",

  // Commands (trigger mutations via RPC)
  deliverConversationMessage: "pan.deliverConversationMessage",
  /** Only for pages from before PAN-7275; it sends nothing. */
  sendConversationMessage: "pan.sendConversationMessage",
  startPlanning: "pan.startPlanning",
  startAgent: "pan.startAgent",
  deepWipe: "pan.deepWipe",
  sendTerminalInput: "pan.sendTerminalInput",
  resizeTerminal: "pan.resizeTerminal",

  // Editor integration (PAN-966)
  shellOpenInEditor: "pan.shellOpenInEditor",
  getAvailableEditors: "pan.getAvailableEditors",

  // Browser integration (PAN-4762)
  shellOpenInBrowser: "pan.shellOpenInBrowser",
  getAvailableBrowsers: "pan.getAvailableBrowsers",
} as const

// ─── Error types ──────────────────────────────────────────────────────────────

export class PanRpcError extends Schema.TaggedError<PanRpcError>()("PanRpcError", {
  message: Schema.String,
  code: Schema.optional(Schema.String),
}) {}

// ─── Terminal types ───────────────────────────────────────────────────────────

export const TerminalOutput = Schema.Struct({
  sessionName: Schema.String,
  data: Schema.String,
})
export type TerminalOutput = typeof TerminalOutput.Type

export const AgentOutput = Schema.Struct({
  agentId: Schema.String,
  line: Schema.String,
})
export type AgentOutput = typeof AgentOutput.Type

// ─── Plan mode types ─────────────────────────────────────────────────────────

export const ProposedPlan = Schema.Struct({
  id: Schema.String,
  plan: Schema.String,
  planFilePath: Schema.optional(Schema.String),
  status: Schema.Literals(['pending', 'approved', 'rejected']),
  createdAt: Schema.String,
  resolvedAt: Schema.optional(Schema.String),
})
export type ProposedPlan = typeof ProposedPlan.Type

// ─── Compact boundary types ──────────────────────────────────────────────────

export const CompactBoundary = Schema.Struct({
  id: Schema.String,
  timestamp: Schema.String,
  trigger: Schema.optional(Schema.String),
  preTokens: Schema.optional(Schema.Number),
  model: Schema.optional(Schema.String),
})
export type CompactBoundary = typeof CompactBoundary.Type

export const ContextUsage = Schema.Struct({
  activeBytes: Schema.Number,
  estimatedTokens: Schema.Number,
  contextWindow: Schema.Number,
  percentUsed: Schema.Number,
  /**
   * Optional breakdown of the last assistant turn — surfaced by the click
   * popover on the ContextWindowMeter so users can see WHY the meter says
   * what it does. Computed by `computeContextUsage()` from JSONL `usage`.
   */
  lastInputTokens: Schema.optional(Schema.Number),
  lastCacheReadTokens: Schema.optional(Schema.Number),
  lastCacheCreationTokens: Schema.optional(Schema.Number),
  /** Highest input_tokens ever observed in this window — triggers 1M detection. */
  maxObservedInputTokens: Schema.optional(Schema.Number),
  /** Model the most recent assistant turn ran under (from JSONL). */
  lastModel: Schema.optional(Schema.NullOr(Schema.String)),
  /** PAN-4255: effort observed in the transcript (assistant `effort` or an /effort confirmation). Claude Code only. */
  lastEffort: Schema.optional(Schema.NullOr(Schema.String)),
  /** ISO timestamp of the most recent assistant turn. */
  lastTurnAt: Schema.optional(Schema.NullOr(Schema.String)),
})
export type ContextUsage = typeof ContextUsage.Type

// ─── Chat / conversation message types (PAN-451) ──────────────────────────────

export const ChatMessage = Schema.Struct({
  id: Schema.String,
  role: Schema.Literals(['user', 'assistant', 'system']),
  text: Schema.String,
  turnId: Schema.optional(Schema.String),
  createdAt: Schema.String,
  completedAt: Schema.optional(Schema.String),
  streaming: Schema.optional(Schema.Boolean),
  sequence: Schema.optional(Schema.Number),
  /** True on a user row that is a self-contained completed local command (e.g. a
   * Claude Code built-in slash command like `/effort high`) rather than an open
   * prompt — working-state heuristics must not treat it as an in-flight turn
   * (PAN-5690 review: D4 amendment). */
  localCommand: Schema.optional(Schema.Boolean),
  /** PAN-8319: the coding agent wrote this row in place of an answer, because the provider refused the request. */
  apiError: Schema.optional(Schema.Boolean),
  /** PAN-7204: who put a user row into the transcript; absent from an older server. */
  kind: Schema.optional(Schema.Literals(['typed', 'agent', 'system', 'handoff'])),
  /** PAN-7204: the recorded sender of an `agent` row; absent when nobody recorded it. */
  senderName: Schema.optional(Schema.String),
  /** PAN-8481: an assistant row that the agent wrote to its operator alone in the middle of a turn. Never its answer. */
  aside: Schema.optional(Schema.Boolean),
})
export type ChatMessage = typeof ChatMessage.Type

/** PAN-7375: one picture inside a tool result. Its data stays in the transcript; the picture route serves it. */
export const ToolPicture = Schema.Struct({
  mediaType: Schema.Literals(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
  /** Decoded size; absent when the transcript does not hold it (Kimi). */
  bytes: Schema.optional(Schema.Number),
  /** Original size in pixels, when the transcript names it. */
  width: Schema.optional(Schema.Number),
  height: Schema.optional(Schema.Number),
})
export type ToolPicture = typeof ToolPicture.Type

export const WorkLogEntry = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.String,
  label: Schema.String,
  detail: Schema.optional(Schema.String),
  /** Tool result output (populated when tool_result is received). */
  result: Schema.optional(Schema.String),
  command: Schema.optional(Schema.String),
  changedFiles: Schema.optional(Schema.Array(Schema.String)),
  tone: Schema.Literals(['thinking', 'tool', 'info', 'error']),
  toolTitle: Schema.optional(Schema.String),
  /** Raw tool_use input dict — drives per-tool expanded rendering (PAN-1459). */
  toolInput: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  sequence: Schema.optional(Schema.Number),
  /** PAN-4558: UTF-8 byte length of a `result` the wire projection removed. */
  resultBytes: Schema.optional(Schema.Number),
  /** PAN-4558: the wire projection removed or cut a tool body; fetch the full entry on expand. */
  bodyOmitted: Schema.optional(Schema.Boolean),
  /** PAN-7375: the pictures in the tool result, in order; absent when there are none. */
  pictures: Schema.optional(Schema.Array(ToolPicture)),
})
export type WorkLogEntry = typeof WorkLogEntry.Type

/** A human-origin message read from a subagent's own sidechain transcript (PAN-4247). */
export const SubagentHumanInput = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  createdAt: Schema.String,
})
export type SubagentHumanInput = typeof SubagentHumanInput.Type

export const SubagentSummary = Schema.Struct({
  agentId: Schema.String,
  agentType: Schema.String,
  description: Schema.String,
  toolUseId: Schema.String,
  spawnDepth: Schema.Number,
  status: Schema.Literals(['running', 'done']),
  /** True for a background subagent, launched with `requestShape: "background"` (PAN-4247). */
  background: Schema.optional(Schema.Boolean),
  /** Recent human-origin sidechain inputs, most useful when a message routed into this subagent instead of the main conversation (PAN-4247). */
  humanInputs: Schema.optional(Schema.Array(SubagentHumanInput)),
})
export type SubagentSummary = typeof SubagentSummary.Type

/** PAN-6386: a Bash command Claude Code moved to the background, with its output tail. */
export const BackgroundTaskOutput = Schema.Struct({
  /** The Bash `tool_use.id`; equals the work-log entry id. */
  toolUseId: Schema.String,
  /** Claude Code's background task id, e.g. `bew3zbuio`. */
  taskId: Schema.String,
  status: Schema.Literals(['running', 'completed', 'failed', 'killed', 'unknown']),
  /** ISO timestamp of the launch record. Optional: older fixtures and stream chunks decoded
   * against this schema may omit it. */
  launchedAt: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.Number),
  /** Last lines of the output file: ANSI removed, carriage returns applied, ≤ 40 lines, ≤ 4096 bytes. */
  tail: Schema.String,
  /** Output file size in bytes. 0 while a buffering pipe holds the output. */
  outputBytes: Schema.Number,
  /** Output exists before the first line of `tail`. */
  truncated: Schema.Boolean,
  /** Why no output was read: the transcript path failed the path rule, or the file is gone. */
  unavailable: Schema.optional(Schema.Literals(['outside-session', 'missing'])),
})
export type BackgroundTaskOutput = typeof BackgroundTaskOutput.Type

/** PAN-4558: where a windowed response or page sits in the whole transcript. */
export const ConversationWindow = Schema.Struct({
  /** Encoded timeline key of the oldest contiguous entry; pass as `before=` for the next older page. */
  cursor: Schema.NullOr(Schema.String),
  hasOlder: Schema.Boolean,
  /** `"<dev>:<ino>"` of the transcript file the window was read from. */
  transcript: Schema.optional(Schema.String),
  /** PAN-5211: the server holds only this transcript's newest records; older pages load from disk. */
  bounded: Schema.optional(Schema.Boolean),
})
export type ConversationWindow = typeof ConversationWindow.Type

/** PAN-4558: what a resubscribing client already holds. */
export const ConversationResume = Schema.Struct({
  afterSequence: Schema.Number,
  openIds: Schema.Array(Schema.String),
  transcript: Schema.String,
})
export type ConversationResume = typeof ConversationResume.Type

/**
 * Response shape for GET /api/agents/:id/conversation.
 * Shared between the dashboard server route and the frontend TerminalPanel.
 */
export const ConversationResponse = Schema.Struct({
  messages: Schema.Array(ChatMessage),
  workLog: Schema.Array(WorkLogEntry),
  streaming: Schema.Boolean,
  totalCost: Schema.Number,
  /** Total token throughput (input + output + cache read + cache write). */
  totalTokens: Schema.optional(Schema.Number),
  byteOffset: Schema.Number,
  proposedPlan: Schema.optional(ProposedPlan),
  compactBoundaries: Schema.optional(Schema.Array(CompactBoundary)),
  contextUsage: Schema.optional(Schema.NullOr(ContextUsage)),
  subagents: Schema.optional(Schema.Array(SubagentSummary)),
  /** PAN-4255: effort read from the agent's transcript (claude-code only). */
  observedEffort: Schema.optional(Schema.NullOr(EffortLevelSchema)),
  /** PAN-4255: the effort the agent was launched/pinned with and its EffortSource layer. */
  effortResolution: Schema.optional(Schema.NullOr(Schema.Struct({ effort: EffortLevelSchema, source: Schema.String }))),
  /** PAN-4558: present on windowed and paged responses only. */
  window: Schema.optional(ConversationWindow),
})
export type ConversationResponse = typeof ConversationResponse.Type

export const ConversationEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('messages'),
    messages: Schema.Array(ChatMessage),
    workLog: Schema.Array(WorkLogEntry),
    streaming: Schema.Boolean,
    snapshot: Schema.optional(Schema.Boolean),
    /** Confirmed transcript replacement/truncation; replace even a shorter cached history. */
    reset: Schema.optional(Schema.Boolean),
    /** Metadata represents the whole parsed state, including absent plans/boundaries. */
    metadataSnapshot: Schema.optional(Schema.Boolean),
    totalCost: Schema.optional(Schema.Number),
    proposedPlan: Schema.optional(ProposedPlan),
    compactBoundaries: Schema.optional(Schema.Array(CompactBoundary)),
    contextUsage: Schema.optional(Schema.NullOr(ContextUsage)),
    /** PAN-4558: set on windowed snapshots; older history is paged in by `window.cursor`. */
    window: Schema.optional(ConversationWindow),
  }),
  Schema.Struct({
    kind: Schema.Literal('discovering'),
  }),
  Schema.Struct({
    kind: Schema.Literal('subagents'),
    subagents: Schema.Array(SubagentSummary),
  }),
  Schema.Struct({
    kind: Schema.Literal('backgroundTasks'),
    /** Upserts keyed by `toolUseId`; the first event after subscribe carries every tracked task. */
    tasks: Schema.Array(BackgroundTaskOutput),
  }),
])
export type ConversationEvent = typeof ConversationEvent.Type

// ─── Session Tree Delta (PAN-821) ─────────────────────────────────────────────

export const SessionTreeDelta = Schema.Struct({
  kind: Schema.Literals(['session_added', 'session_removed', 'presence_changed', 'status_changed', 'pending_input_changed']),
  issueId: Schema.String,
  sessionId: Schema.String,
  presence: Schema.optional(SessionNodePresence),
  status: Schema.optional(AgentStatus),
  awaitingInput: Schema.optional(Schema.Boolean),
  awaitingInputPrompt: Schema.optional(Schema.String),
  awaitingInputReason: Schema.optional(Schema.String),
  pendingInputKinds: Schema.optional(Schema.Array(Schema.String)),
  timestamp: Schema.String,
})
export type SessionTreeDelta = typeof SessionTreeDelta.Type

// ─── RPC definitions ──────────────────────────────────────────────────────────

/** 1. Subscribe to the live domain event stream (stream) */
export const SubscribeDomainEventsRpc = Rpc.make(WS_METHODS.subscribeDomainEvents, {
  payload: Schema.Struct({
    /** PAN-7177: send `needs_you.changed`. An older page does not ask: it cannot decode the event, and its stream would fail. */
    needsYou: Schema.optional(Schema.Boolean),
    /**
     * PAN-8411: send `dashboard.lifecycle_started`, the notice of a planned restart. An older page does not
     * ask: it would end its restarting phase only on an event the new server never sends, and block sending.
     */
    restartNotice: Schema.optional(Schema.Boolean),
  }),
  success: DomainEvent,
  stream: true,
})

/** 1a. Subscribe to transient UI commands such as "open this path" (stream, PAN-5349) */
export const SubscribeUiCommandsRpc = Rpc.make(WS_METHODS.subscribeUiCommands, {
  payload: Schema.Struct({}),
  success: UiCommand,
  stream: true,
})

/** Token use per minute: one complete snapshot a minute while subscribed (stream, PAN-7208) */
export const SubscribeTokenRateRpc = Rpc.make(WS_METHODS.subscribeTokenRate, {
  payload: Schema.Struct({}),
  success: TokenRateSnapshot,
  stream: true,
})

/**
 * The revision of the small status answers: the current one, then each new one (stream, PAN-7177).
 * The server checks those answers only while a client holds this stream, so a page holds it only
 * while it is visible, and only after `GET /api/page-status` has answered: a server that does not
 * know the method would end every stream on the socket. The two optional fields reach every reader
 * of the stream, so they hold names and one boolean, never an answer (PAN-7355).
 */
export const SubscribePageStatusRpc = Rpc.make(WS_METHODS.subscribePageStatus, {
  payload: Schema.Struct({}),
  success: Schema.Struct({
    revision: Schema.Number,
    /** What changed since the last message. Absent: read `GET /api/page-status` (the first message, or an answer that came or went). */
    changed: Schema.optional(Schema.Array(Schema.String)),
    /** Whether Overdeck speaks now (PAN-7355). */
    speaking: Schema.optional(Schema.Boolean),
  }),
  stream: true,
})

/** 1b. Subscribe to the live domain event stream for one issue (stream) */
export const SubscribeIssueEventsRpc = Rpc.make(WS_METHODS.subscribeIssueEvents, {
  payload: Schema.Struct({ issueId: IssueId }),
  success: DomainEvent,
  stream: true,
})

/** 2. Subscribe to raw terminal output for a tmux session (stream) */
export const SubscribeTerminalRpc = Rpc.make(WS_METHODS.subscribeTerminal, {
  payload: Schema.Struct({ sessionName: Schema.String, cols: Schema.Number, rows: Schema.Number }),
  success: TerminalOutput,
  error: PanRpcError,
  stream: true,
})

/** 3. Subscribe to buffered agent stdout (stream) */
export const SubscribeAgentOutputRpc = Rpc.make(WS_METHODS.subscribeAgentOutput, {
  payload: Schema.Struct({ agentId: Schema.String }),
  success: AgentOutput,
  error: PanRpcError,
  stream: true,
})

/** 4. Get current dashboard snapshot (unary) */
export const GetSnapshotRpc = Rpc.make(WS_METHODS.getSnapshot, {
  payload: Schema.Struct({}),
  success: DashboardSnapshot,
  error: PanRpcError,
})

/**
 * PAN-4559: the server answers this instead of events when the gap after
 * fromSequence exceeds its replay cap; the client re-bootstraps via getSnapshot.
 */
export const ReplayTooFarBehind = Schema.Struct({ tooFarBehind: Schema.Literal(true) })
export type ReplayTooFarBehind = typeof ReplayTooFarBehind.Type

/** Replay result: the missed events (unchanged array shape), or ReplayTooFarBehind. */
export const ReplayEventsResult = Schema.Union([Schema.Array(DomainEvent), ReplayTooFarBehind])
export type ReplayEventsResult = typeof ReplayEventsResult.Type

/** 5. Replay events since a given sequence number (unary) */
export const ReplayEventsRpc = Rpc.make(WS_METHODS.replayEvents, {
  payload: Schema.Struct({ fromSequence: SequenceNumber }),
  success: ReplayEventsResult,
  error: PanRpcError,
})

/** 6. Open a terminal session / attach PTY (unary) */
export const TerminalOpenRpc = Rpc.make(WS_METHODS.terminalOpen, {
  payload: Schema.Struct({ sessionName: Schema.String, cols: Schema.Number, rows: Schema.Number }),
  success: Schema.Struct({ sessionName: Schema.String }),
  error: PanRpcError,
})

/** 7. Write data to a terminal session (unary) */
export const TerminalWriteRpc = Rpc.make(WS_METHODS.terminalWrite, {
  payload: Schema.Struct({ sessionName: Schema.String, data: Schema.String }),
  error: PanRpcError,
})

/** 8. Resize a terminal session (unary) */
export const TerminalResizeRpc = Rpc.make(WS_METHODS.terminalResize, {
  payload: Schema.Struct({ sessionName: Schema.String, cols: Schema.Number, rows: Schema.Number }),
  error: PanRpcError,
})

/** 9. Close a terminal session (unary) */
export const TerminalCloseRpc = Rpc.make(WS_METHODS.terminalClose, {
  payload: Schema.Struct({ sessionName: Schema.String }),
  error: PanRpcError,
})

export const ReadWorkspaceFileInput = Schema.Struct({
  issueId: IssueId,
  relativePath: Schema.String,
  line: Schema.optional(Schema.Number),
  contextLines: Schema.optional(Schema.Number),
})
export type ReadWorkspaceFileInput = typeof ReadWorkspaceFileInput.Type

export const ReadWorkspaceFileResult = Schema.Struct({
  text: Schema.String,
  lang: Schema.String,
  truncated: Schema.Boolean,
  totalLines: Schema.Number,
})
export type ReadWorkspaceFileResult = typeof ReadWorkspaceFileResult.Type

/** 10b. Read a workspace file for inline previews (unary) */
export const ReadWorkspaceFileRpc = Rpc.make(WS_METHODS.readWorkspaceFile, {
  payload: ReadWorkspaceFileInput,
  success: ReadWorkspaceFileResult,
  error: PanRpcError,
})

export const ReadFileAtPathInput = Schema.Struct({
  path: Schema.String,
})
export type ReadFileAtPathInput = typeof ReadFileAtPathInput.Type

export const ReadFileAtPathResult = Schema.Struct({
  text: Schema.String,
  lang: Schema.String,
  mtimeMs: Schema.Number,
  totalLines: Schema.Number,
  /** True when the resolved file is inside a registered project root or OVERDECK_HOME, so writeFileAtPath will accept it (PAN-4583). */
  writable: Schema.Boolean,
})
export type ReadFileAtPathResult = typeof ReadFileAtPathResult.Type

/**
 * 10b-2. Read an allowlisted markdown file or xBRIEF plan by absolute path (PAN-3260, PAN-7058).
 *
 * Unlike ReadWorkspaceFileRpc this takes no issueId — the internal markdown
 * editor pane opens files reached from surfaces with no workspace context
 * (e.g. a repo-root file chip inside a conversation). The server reads any
 * existing markdown file whose realpath is inside the operator's home
 * directory or a write root (registered project roots + OVERDECK_HOME), and
 * sets `writable` to whether it is inside a write root (PAN-4583). Writes
 * stay limited to the write roots — see WriteFileAtPathRpc. A `.json` file is
 * answered only when it is an xBRIEF document; any other rejects with
 * UNSUPPORTED_FILE_TYPE.
 */
export const ReadFileAtPathRpc = Rpc.make(WS_METHODS.readFileAtPath, {
  payload: ReadFileAtPathInput,
  success: ReadFileAtPathResult,
  error: PanRpcError,
})

export const WriteFileAtPathInput = Schema.Struct({
  path: Schema.String,
  content: Schema.String,
  expectedMtimeMs: Schema.optional(Schema.Number),
})
export type WriteFileAtPathInput = typeof WriteFileAtPathInput.Type

export const WriteFileAtPathResult = Schema.Struct({
  mtimeMs: Schema.Number,
})
export type WriteFileAtPathResult = typeof WriteFileAtPathResult.Type

/**
 * 10b-3. Write an allowlisted markdown file or xBRIEF plan by absolute path (PAN-3260, PAN-7058).
 *
 * `expectedMtimeMs` enables optimistic concurrency: a stale value is
 * rejected with a PanRpcError code of WRITE_CONFLICT and nothing is
 * written. Omitting it (e.g. an explicit Overwrite action) skips the check.
 * The path must resolve inside a registered project root or OVERDECK_HOME;
 * anything else rejects with PATH_NOT_ALLOWED. A plan is replaced only by a
 * valid plan (INVALID_PLAN) and only with `expectedMtimeMs`.
 */
export const WriteFileAtPathRpc = Rpc.make(WS_METHODS.writeFileAtPath, {
  payload: WriteFileAtPathInput,
  success: WriteFileAtPathResult,
  error: PanRpcError,
})

// ─── File explorer (PAN-5183) ────────────────────────────────────────────────
//
// Root-scoped file tree, file reads, git status and actions, search and a
// change stream. Schemas live in ./explorer. Errors carry a PanRpcError code
// from EXPLORER_ERROR_CODES.

export const ExplorerListDirRpc = Rpc.make(WS_METHODS.explorerListDir, {
  payload: ExplorerListDirInput,
  success: ExplorerListDirResult,
  error: PanRpcError,
})

export const ExplorerReadFileRpc = Rpc.make(WS_METHODS.explorerReadFile, {
  payload: ExplorerReadFileInput,
  success: ExplorerReadFileResult,
  error: PanRpcError,
})

export const ExplorerWriteFileRpc = Rpc.make(WS_METHODS.explorerWriteFile, {
  payload: ExplorerWriteFileInput,
  success: ExplorerWriteFileResult,
  error: PanRpcError,
})

export const ExplorerCreateRpc = Rpc.make(WS_METHODS.explorerCreate, {
  payload: ExplorerCreateInput,
  success: ExplorerEntryResult,
  error: PanRpcError,
})

export const ExplorerRenameRpc = Rpc.make(WS_METHODS.explorerRename, {
  payload: ExplorerRenameInput,
  success: ExplorerEntryResult,
  error: PanRpcError,
})

export const ExplorerCopyRpc = Rpc.make(WS_METHODS.explorerCopy, {
  payload: ExplorerCopyInput,
  success: ExplorerEntryResult,
  error: PanRpcError,
})

export const ExplorerDeleteRpc = Rpc.make(WS_METHODS.explorerDelete, {
  payload: ExplorerDeleteInput,
  success: ExplorerDeleteResult,
  error: PanRpcError,
})

export const ExplorerRestoreRpc = Rpc.make(WS_METHODS.explorerRestore, {
  payload: ExplorerRestoreInput,
  success: ExplorerRestoreResult,
  error: PanRpcError,
})

export const ExplorerGitStatusRpc = Rpc.make(WS_METHODS.explorerGitStatus, {
  payload: ExplorerGitStatusInput,
  success: ExplorerGitStatusResult,
  error: PanRpcError,
})

export const ExplorerGitStageRpc = Rpc.make(WS_METHODS.explorerGitStage, {
  payload: ExplorerGitStageInput,
  success: ExplorerGitStageResult,
  error: PanRpcError,
})

export const ExplorerSearchFilesRpc = Rpc.make(WS_METHODS.explorerSearchFiles, {
  payload: ExplorerSearchFilesInput,
  success: ExplorerSearchFilesResult,
  error: PanRpcError,
})

export const ExplorerSearchContentRpc = Rpc.make(WS_METHODS.explorerSearchContent, {
  payload: ExplorerSearchContentInput,
  success: ExplorerSearchContentResult,
  error: PanRpcError,
})

export const ExplorerWatchRpc = Rpc.make(WS_METHODS.explorerWatch, {
  payload: ExplorerWatchInput,
  success: ExplorerWatchBatch,
  error: PanRpcError,
  stream: true,
})

/** Stream new commits of a workspace into an open timelapse (PAN-6669 D13). */
export const SubscribeTimelapseLiveRpc = Rpc.make(WS_METHODS.subscribeTimelapseLive, {
  payload: SubscribeTimelapseLiveInput,
  success: TimelapseLiveBatch,
  error: PanRpcError,
  stream: true,
})

export const ExplorerBeginEditRpc = Rpc.make(WS_METHODS.explorerBeginEdit, {
  payload: ExplorerBeginEditInput,
  success: ExplorerBeginEditResult,
  error: PanRpcError,
})

/** The portable code link for a file or folder in a root (PAN-6657). */
export const ExplorerCodeLinkRpc = Rpc.make(WS_METHODS.explorerCodeLink, {
  payload: ExplorerCodeLinkInput,
  success: ExplorerCodeLinkResult,
  error: PanRpcError,
})

/** Wiki browse (PAN-6388): the wikis an explorer root holds. */
export const WikiRootsRpc = Rpc.make(WS_METHODS.wikiRoots, {
  payload: WikiRootsInput,
  success: WikiRootsResult,
  error: PanRpcError,
})

/** Wiki browse (PAN-6388): the scan of one wiki. Page text is read with pan.explorerReadFile. */
export const WikiIndexRpc = Rpc.make(WS_METHODS.wikiIndex, {
  payload: WikiIndexInput,
  success: WikiIndexResult,
  error: PanRpcError,
})

/**
 * 10c. Resolve whether a file path candidate exists on disk (PAN-1457).
 *
 * Used by MarkdownFileLink to decide whether a path-like token in chat
 * markdown should render as a clickable chip. Returns exists=false for
 * phantom paths (`conv/2209`, `users/foo`) and exists=true with kind for
 * real files and directories (including bare directory references like
 * `src/components/Foo` that the regex heuristic alone cannot validate).
 *
 * Security:
 *   - Pure stat — never reads file contents, never enumerates directories.
 *   - Relative paths resolve under cwd; absolute paths are statted directly.
 *   - Caller is responsible for sending only paths surfaced from their own
 *     conversation context; the resolver does not gate by issueId because
 *     chat happens outside any single workspace.
 */
export const ResolveFilePathExistsInput = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  path: Schema.String,
})
export type ResolveFilePathExistsInput = typeof ResolveFilePathExistsInput.Type

export const ResolveFilePathExistsResult = Schema.Struct({
  exists: Schema.Boolean,
  kind: Schema.NullOr(Schema.Literals(['file', 'dir'])),
})
export type ResolveFilePathExistsResult = typeof ResolveFilePathExistsResult.Type

export const ResolveFilePathExistsRpc = Rpc.make(WS_METHODS.resolveFilePathExists, {
  payload: ResolveFilePathExistsInput,
  success: ResolveFilePathExistsResult,
  error: PanRpcError,
})

/** Send a message to a conversation (PAN-7164); the operator's own browser session only. */
export const DeliverConversationMessageRpc = Rpc.make(WS_METHODS.deliverConversationMessage, {
  payload: SendConversationMessageInput,
  success: ConversationMessageUpdate,
  stream: true,
  error: PanRpcError,
})

export const SendConversationMessageRpc = Rpc.make(WS_METHODS.sendConversationMessage, {
  payload: SendConversationMessageInput,
  success: SendConversationMessageResult,
})

/** 11. Start planning for an issue (command) */
export const StartPlanningRpc = Rpc.make(WS_METHODS.startPlanning, {
  payload: Schema.Struct({ issueId: IssueId, options: Schema.optional(Schema.Unknown) }),
  success: Schema.Struct({ queued: Schema.Boolean }),
  error: PanRpcError,
})

/** 12. Start a work agent for an issue (command) */
export const StartAgentRpc = Rpc.make(WS_METHODS.startAgent, {
  payload: Schema.Struct({ issueId: IssueId, options: Schema.optional(Schema.Unknown) }),
  success: Schema.Struct({ agentId: Schema.String }),
  error: PanRpcError,
})

/** 13. Deep-wipe a workspace (destructive command — requires explicit confirmation) */
export const DeepWipeRpc = Rpc.make(WS_METHODS.deepWipe, {
  payload: Schema.Struct({ issueId: IssueId, deleteWorkspace: Schema.optional(Schema.Boolean) }),
  success: Schema.Struct({ wiped: Schema.Boolean }),
  error: PanRpcError,
})

/** 14. Send input to a terminal session (command) */
export const SendTerminalInputRpc = Rpc.make(WS_METHODS.sendTerminalInput, {
  payload: Schema.Struct({ sessionName: Schema.String, data: Schema.String }),
  error: PanRpcError,
})

/** 15. Resize a terminal session (command) */
export const ResizeTerminalRpc = Rpc.make(WS_METHODS.resizeTerminal, {
  payload: Schema.Struct({ sessionName: Schema.String, cols: Schema.Number, rows: Schema.Number }),
  error: PanRpcError,
})

/** 16. Subscribe to structured conversation messages from a JSONL session file (stream, PAN-451) */
export const SubscribeConversationMessagesRpc = Rpc.make(WS_METHODS.subscribeConversationMessages, {
  payload: Schema.Struct({
    conversationName: Schema.String,
    agentId: Schema.optional(Schema.String),
    /** PAN-4558: what the client already holds; the server sends only newer or newly settled rows. */
    resume: Schema.optional(ConversationResume),
  }),
  success: ConversationEvent,
  error: PanRpcError,
  stream: true,
})

/** 17. Subscribe to live session tree deltas for a project (stream, PAN-821) */
export const SubscribeProjectSessionTreeRpc = Rpc.make(WS_METHODS.subscribeProjectSessionTree, {
  payload: Schema.Struct({ projectKey: Schema.String }),
  success: SessionTreeDelta,
  error: PanRpcError,
  stream: true,
})

/** 19. Open a workspace in an editor (PAN-966) */
export const ShellOpenInEditorRpc = Rpc.make(WS_METHODS.shellOpenInEditor, {
  payload: OpenInEditorInput,
  error: PanRpcError,
})

/** 19. Get available (installed) editors (PAN-966) */
export const GetAvailableEditorsRpc = Rpc.make(WS_METHODS.getAvailableEditors, {
  success: Schema.Struct({
    editors: Schema.Array(EditorIdSchema),
    /**
     * Default cwd to open when no project/workspace is selected — the
     * "devroot" fallback. `~/Projects` if it exists, else `$HOME`.
     */
    defaultCwd: Schema.String,
  }),
  error: PanRpcError,
})

/** Open a local file in a browser (PAN-4762) */
export const ShellOpenInBrowserRpc = Rpc.make(WS_METHODS.shellOpenInBrowser, {
  payload: OpenInBrowserInput,
  error: PanRpcError,
})

/** Get available (installed) browsers (PAN-4762) */
export const GetAvailableBrowsersRpc = Rpc.make(WS_METHODS.getAvailableBrowsers, {
  success: Schema.Struct({ browsers: Schema.Array(BrowserIdSchema) }),
  error: PanRpcError,
})

// ─── Conversation Discovery RPC procs (PAN-457) ───────────────────────────────

const DiscoveredSessionListResult = Schema.Struct({
  sessions: Schema.Array(DiscoveredSessionSnapshot),
  count: Schema.Number,
  total: Schema.Number,
})

const SessionsFeedPayload = Schema.Struct({
  harness: Schema.optional(Schema.String),
  workspacePath: Schema.optional(Schema.String),
  primaryModel: Schema.optional(Schema.String),
  managed: Schema.optional(Schema.Boolean),
  unmanaged: Schema.optional(Schema.Boolean),
  since: Schema.optional(Schema.String),
  before: Schema.optional(Schema.String),
  after: Schema.optional(Schema.String),
  minCost: Schema.optional(Schema.Number),
  maxCost: Schema.optional(Schema.Number),
  minMessages: Schema.optional(Schema.Number),
  tags: Schema.optional(Schema.Array(Schema.String)),
  tools: Schema.optional(Schema.Array(Schema.String)),
  files: Schema.optional(Schema.Array(Schema.String)),
  issueId: Schema.optional(Schema.String),
  enrichmentLevel: Schema.optional(Schema.Number),
  enriched: Schema.optional(Schema.Boolean),
  notEnriched: Schema.optional(Schema.Boolean),
  query: Schema.optional(Schema.String),
  semantic: Schema.optional(Schema.Boolean),
  similarTo: Schema.optional(Schema.Number),
  limit: Schema.optional(Schema.Number),
  offset: Schema.optional(Schema.Number),
  cursor: Schema.optional(Schema.String),
  source: Schema.optional(Schema.Literals(['discovered', 'managed-archived'])),
})

const SessionsFeedListResult = Schema.Struct({
  rows: Schema.Array(SessionsFeedRowSnapshot),
  nextCursor: Schema.NullOr(Schema.String),
})

const DiscoveredSessionSearchResult = Schema.Struct({
  sessions: Schema.Array(DiscoveredSessionSnapshot),
  total: Schema.Number,
  mode: Schema.String,
  durationMs: Schema.Number,
  error: Schema.optional(Schema.String),
})

const DiscoveredSessionStatsResult = Schema.Struct({
  total: Schema.Number,
  enriched: Schema.Number,
  embedded: Schema.Number,
  managedCount: Schema.Number,
  embeddingModels: Schema.optional(Schema.Array(Schema.Struct({
    model: Schema.String,
    embedded: Schema.Number,
  }))),
})

const ConversationCostTotals = Schema.Struct({
  sessionCount: Schema.Number,
  totalCost: Schema.Number,
  totalTokensIn: Schema.Number,
  totalTokensOut: Schema.Number,
})

/** Scan conversations (trigger discovery) */
export const ScanConversationsRpc = Rpc.make(WS_METHODS.scanConversations, {
  payload: Schema.Struct({
    mode: Schema.Literals(['targeted', 'watched', 'system']),
    dirs: Schema.optional(Schema.Array(Schema.String)),
    dryRun: Schema.optional(Schema.Boolean),
  }),
  success: ScanResult,
  error: PanRpcError,
})

/** Search discovered sessions with filters + optional FTS query */
export const SearchConversationsRpc = Rpc.make(WS_METHODS.searchConversations, {
  payload: ConversationFilter,
  success: DiscoveredSessionSearchResult,
  error: PanRpcError,
})

/** List discovered sessions (recent, with optional managed/unmanaged filter) */
export const ListDiscoveredSessionsRpc = Rpc.make(WS_METHODS.listDiscoveredSessions, {
  payload: ConversationFilter,
  success: DiscoveredSessionListResult,
  error: PanRpcError,
})

/** List the unified discovered + managed archived sessions feed */
export const ListSessionsFeedRpc = Rpc.make(WS_METHODS.listSessionsFeed, {
  payload: SessionsFeedPayload,
  success: SessionsFeedListResult,
  error: PanRpcError,
})

/** Get facet buckets for the unified sessions feed */
export const GetSessionsFeedFacetsRpc = Rpc.make(WS_METHODS.getSessionsFeedFacets, {
  payload: SessionsFeedPayload,
  success: SessionsFeedFacetsSnapshot,
  error: PanRpcError,
})

/** Get a single discovered session by ID */
export const GetDiscoveredSessionRpc = Rpc.make(WS_METHODS.getDiscoveredSession, {
  payload: Schema.Struct({ id: Schema.Number }),
  success: DiscoveredSessionSnapshot,
  error: PanRpcError,
})

/** Enrich sessions by ID or filter */
export const EnrichSessionsRpc = Rpc.make(WS_METHODS.enrichSessions, {
  payload: Schema.Struct({
    ids: Schema.optional(Schema.Array(Schema.Number)),
    filter: Schema.optional(ConversationFilter),
    level: Schema.Literals([1, 2, 3]),
    model: Schema.optional(Schema.String),
    fullTranscript: Schema.optional(Schema.Boolean),
    customPrompt: Schema.optional(Schema.String),
    upgrade: Schema.optional(Schema.Boolean),
    limit: Schema.optional(Schema.Number),
    confirmed: Schema.optional(Schema.Boolean),
    force: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    processed: Schema.Number,
    totalCost: Schema.Number,
    failures: Schema.Number,
  }),
  error: PanRpcError,
})

/** Generate or update embeddings for enriched sessions */
export const EmbedSessionsRpc = Rpc.make(WS_METHODS.embedSessions, {
  payload: Schema.Struct({
    ids: Schema.optional(Schema.Array(Schema.Number)),
    regenerate: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    total: Schema.Number,
    embedded: Schema.Number,
    model: Schema.String,
  }),
  error: PanRpcError,
})

/** Aggregate cost totals for discovered sessions */
export const GetConversationCostRpc = Rpc.make(WS_METHODS.getConversationCost, {
  payload: ConversationFilter,
  success: ConversationCostTotals,
  error: PanRpcError,
})

/** Aggregate workspace cost totals for the full filtered corpus */
export const GetConversationCostByWorkspaceRpc = Rpc.make(WS_METHODS.getConversationCostByWorkspace, {
  payload: ConversationFilter,
  success: ConversationCostSummary,
  error: PanRpcError,
})

/** Discovery index statistics */
export const GetConversationStatsRpc = Rpc.make(WS_METHODS.getConversationStats, {
  payload: Schema.Struct({}),
  success: DiscoveredSessionStatsResult,
  error: PanRpcError,
})

// ─── RPC Group ────────────────────────────────────────────────────────────────

/** All Overdeck WebSocket RPC methods */
export const PanRpcGroup = RpcGroup.make(
  SubscribeDomainEventsRpc,
  SubscribeUiCommandsRpc,
  SubscribeTokenRateRpc,
  SubscribePageStatusRpc,
  SubscribeIssueEventsRpc,
  SubscribeTerminalRpc,
  SubscribeAgentOutputRpc,
  GetSnapshotRpc,
  ReplayEventsRpc,
  ReadWorkspaceFileRpc,
  ReadFileAtPathRpc,
  WriteFileAtPathRpc,
  ResolveFilePathExistsRpc,
  ExplorerListDirRpc,
  ExplorerReadFileRpc,
  ExplorerWriteFileRpc,
  ExplorerCreateRpc,
  ExplorerRenameRpc,
  ExplorerCopyRpc,
  ExplorerDeleteRpc,
  ExplorerRestoreRpc,
  ExplorerGitStatusRpc,
  ExplorerGitStageRpc,
  ExplorerSearchFilesRpc,
  ExplorerSearchContentRpc,
  ExplorerWatchRpc,
  ExplorerBeginEditRpc,
  ExplorerCodeLinkRpc,
  SubscribeTimelapseLiveRpc,
  WikiRootsRpc,
  WikiIndexRpc,
  TerminalOpenRpc,
  TerminalWriteRpc,
  TerminalResizeRpc,
  TerminalCloseRpc,
  DeliverConversationMessageRpc,
  SendConversationMessageRpc,
  StartPlanningRpc,
  StartAgentRpc,
  DeepWipeRpc,
  SendTerminalInputRpc,
  ResizeTerminalRpc,
  SubscribeConversationMessagesRpc,
  SubscribeProjectSessionTreeRpc,
  ShellOpenInEditorRpc,
  GetAvailableEditorsRpc,
  ShellOpenInBrowserRpc,
  GetAvailableBrowsersRpc,
  ScanConversationsRpc,
  SearchConversationsRpc,
  ListDiscoveredSessionsRpc,
  ListSessionsFeedRpc,
  GetSessionsFeedFacetsRpc,
  GetDiscoveredSessionRpc,
  EnrichSessionsRpc,
  EmbedSessionsRpc,
  GetConversationCostRpc,
  GetConversationCostByWorkspaceRpc,
  GetConversationStatsRpc,
)
export type PanRpcGroup = typeof PanRpcGroup
