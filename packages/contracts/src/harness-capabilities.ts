// Declared per-harness behavior decisions (PAN-4562). Consumers read these
// fields instead of comparing harness names, so a new harness changes behavior
// by declaring its capabilities, with no consumer code change.

/** How the launcher delivers Overdeck's context layer to the harness (recorded in the context receipt). */
export type HarnessContextChannel =
  | "append-system-prompt-file"
  | "append-system-prompt"
  | "developer_instructions"
  | "initial-message-envelope"
  | "acp-initial-context"
  | "prime-agent-append-system-prompt"
export type HarnessAttachmentDelivery = "native" | "inline-paths"
export type HarnessBinaryConfigKey = "acp.kimi.binaryPath" | "kimiCode.binaryPath"
export type HarnessLaunchPreflight = "claude-code-model-minimum" | "codex-model-minimum"
/** message = an AskUserQuestion answer is sent as a conversation message; pi-ask-modal = keystrokes drive the open ask modal (a queued message would be swallowed); codex-approval = answered as a numbered approval prompt (PAN-4944), not a question. */
export type HarnessAskAnswerDelivery = "message" | "pi-ask-modal" | "codex-approval"
/** claude-project-hash = resolve via HashResolver; agent-dir = first-message cwd, else the agent dir; first-message-only = first-message cwd, else null. */
export type HarnessWorkspaceResolution = "claude-project-hash" | "agent-dir" | "first-message-only"
/**
 * Which plan sign-in a conversation's model traffic spends (PAN-6058): `codex-native` = the
 * native Codex login; `by-model` = OpenAI models go through CLIProxy's Codex pool, Anthropic
 * models (or none) use the native Claude Code sign-in.
 */
export type HarnessPlanAccountRoute = "codex-native" | "by-model"
/** hot-reload = pack skills load into the running session with /reload-plugins; restart = they load only on a resume (PAN-5465). */
export type HarnessConversationSkillApply = "hot-reload" | "restart"
/** How a typed skill mention is written: slash = /<name> (the harness runs a typed /<skill>), dollar = $<name> (Codex skill mention). */
export type HarnessSkillMention = "slash" | "dollar"
/** The text a harness understands as "run this skill" (PAN-7868): slash = /<name>, dollar = $<name>, sentence = "Use the <name> skill." */
export type HarnessSkillInvocation = HarnessSkillMention | "sentence"

/**
 * How Edit from here / Fork from here truncate a harness's history (PAN-5852):
 * transcript-copy = copy the transcript up to the cut into a new file and resume it;
 * native-revert = the harness's own revert/fork call (Codex thread/revert, thread/fork);
 * fresh-replay = resume a fresh session and deliver the kept history as a seed message;
 * none = neither action is offered.
 */
export type ConversationRewindTier = "transcript-copy" | "native-revert" | "fresh-replay" | "none"

export interface HarnessCapabilities {
  /** Channel the launcher delivers the context layer through. */
  readonly contextChannel: HarnessContextChannel
  /** A conversation start fails unless the initial prompt is confirmed delivered. */
  readonly initialPromptMustLand: boolean
  /** A failed conversation start stops the runtime it launched. */
  readonly stopRuntimeOnStartFailure: boolean
  /** A resume fails unless the resume contract message is confirmed delivered. */
  readonly resumeContractMustLand: boolean
  /** Stopping a conversation also reaps the harness's private daemon. */
  readonly reapsPrivateDaemonOnStop: boolean
  /** native = the harness takes attachments itself; inline-paths = attachment paths are inlined into the message. */
  readonly attachmentDelivery: HarnessAttachmentDelivery
  /** The harness has a native manual /compact command. */
  readonly nativeManualCompact: boolean
  /** PAN-5852: how Edit from here / Fork from here truncate this harness's history. */
  readonly conversationRewind: ConversationRewindTier
  /** Message sends check the pane for a pending input prompt before pasting. */
  readonly paneInputGuard: boolean
  /** Message delivery is confirmed by reading the transcript for the sent turn. */
  readonly transcriptDeliveryReceipt: boolean
  /** The launch host accepts an effort flag for the harness. */
  readonly hostEffortFlag: boolean
  /** Human label used in binary-resolution messages. */
  readonly binaryLabel: string
  /** Install command shown when the binary is missing, or null for none. */
  readonly installHint: string | null
  /** Argv after the binary that updates the CLI in place, or null when Overdeck must not update it (PAN-4654). */
  readonly updateArgs: readonly string[] | null
  /** npm package of the CLI; a binary installed under <prefix>/lib/node_modules/<package>/ is updated with npm (PAN-4654). */
  readonly npmPackage: string | null
  /** Config key holding an operator-configured binary path, or null for none. */
  readonly binaryConfigKey: HarnessBinaryConfigKey | null
  /** Preflight check run before a launch, or null for none. */
  readonly launchPreflight: HarnessLaunchPreflight | null
  /** How the conversation scanner resolves a transcript's workspace. */
  readonly workspaceResolution: HarnessWorkspaceResolution
  /** The conversation scanner correlates transcripts to agents by session id. */
  readonly correlatesBySessionId: boolean
  /**
   * The MCP `answer_question` tool may answer this harness's pending question with a composed
   * message (PAN-4649). Narrower than `askAnswerDelivery`: the tool carries no toolUseId, so it
   * cannot tell a Codex approval from a question and serves only harnesses where a message is
   * always the answer.
   */
  readonly answersQuestionByMessage: boolean
  /** How the dashboard delivers an operator's answer to a pending AskUserQuestion in a conversation. */
  readonly askAnswerDelivery: HarnessAskAnswerDelivery
  /** A conversation may be started on a Fly machine (pan machines add-fly): Claude Code (PAN-4652) and Codex (PAN-4296). */
  readonly runsOnFlyMachine: boolean
  /** Launches get the `overdeck` MCP server with a per-agent token (PAN-4927 D-13): Claude Code (PAN-4932), Codex (PAN-4933 W-INJ2) and the ACP harnesses (PAN-4934). */
  readonly overdeckMcp: boolean
  /** The form a skill picked in the composer / menu, or typed as /<name>, reaches the harness in (PAN-7868); null = it cannot run skills. */
  readonly skillInvocation: HarnessSkillInvocation | null
  /** The composer $ menu inserts a skill as /<name> (slash) or $<name> (dollar); null = no $ menu (PAN-5662). */
  readonly skillMention: HarnessSkillMention | null
  /** How pack skills added to a running conversation load (PAN-5465), or null when this harness gets no conversation packs. */
  readonly conversationSkillApply: HarnessConversationSkillApply | null
  /**
   * A launch that shows a blocking menu and writes no transcript for 180 s is reported as a
   * startup stall (PAN-4242): Claude Code's folder-trust dialog blocks before the first
   * transcript line.
   */
  readonly startupMenuStallSignal: boolean
  /**
   * Which plan sign-in this harness's traffic uses, so an account switch can list the
   * conversations still on the old account (PAN-6058); null = neither plan's login.
   */
  readonly planAccountRoute: HarnessPlanAccountRoute | null
  /**
   * The model providers this harness can run, or null when the harness policy alone decides
   * (PAN-4918). Codex sends the model id to OpenAI with -m.
   */
  readonly servedModelProviders: readonly string[] | null
  /**
   * PAN-8204: a launch can give this harness the base URL of an OpenAI-compatible (chat completions)
   * gateway, its key in a variable, and a model id that holds slashes.
   */
  readonly customGateway: boolean
  /**
   * PAN-5754 D-14: how an isolated agent on this harness is kept from the operator credential.
   * os-sandbox = Overdeck runs every command in the harness's OS sandbox under its isolation policy;
   * write-sandbox = writes are confined but operator secrets stay readable; harness-default = the
   * harness's own sandbox, not configured by Overdeck; none = only the agent token is used.
   */
  readonly agentIsolation: HarnessAgentIsolation
  /** How soon this harness's token use reaches the cost ledger (PAN-7208). */
  readonly tokenReporting: HarnessTokenReporting
  /** PAN-7020: the harness's own transcript can carry background Bash task launch/notification records (Claude Code only). */
  readonly supportsBackgroundTasks: boolean
  /** PAN-7712: the transcript, not the runtime state, says whether a turn of a conversation runs now. */
  readonly transcriptShowsRunningTurn: boolean
  /** PAN-7838: a worker on this harness can act in the operator's own Chrome (`pan worker run --chrome`; Claude Code only). */
  readonly chromeHelper: boolean
}

/**
 * per-request = each model request is recorded as it ends; swept = each request keeps its own time
 * but the cost sweep records it up to 5 minutes later; not-live = recorded once at the end of a
 * turn, or never, so a working session can look as if it writes nothing.
 */
export type HarnessTokenReporting = "per-request" | "swept" | "not-live"

export type HarnessAgentIsolation = "os-sandbox" | "write-sandbox" | "harness-default" | "none"

export const HARNESS_CAPABILITY_KEYS = [
  "contextChannel",
  "initialPromptMustLand",
  "stopRuntimeOnStartFailure",
  "resumeContractMustLand",
  "reapsPrivateDaemonOnStop",
  "attachmentDelivery",
  "nativeManualCompact",
  "conversationRewind",
  "paneInputGuard",
  "transcriptDeliveryReceipt",
  "hostEffortFlag",
  "binaryLabel",
  "installHint",
  "updateArgs",
  "npmPackage",
  "binaryConfigKey",
  "launchPreflight",
  "workspaceResolution",
  "correlatesBySessionId",
  "answersQuestionByMessage",
  "askAnswerDelivery",
  "runsOnFlyMachine",
  "overdeckMcp",
  "skillInvocation",
  "skillMention",
  "conversationSkillApply",
  "startupMenuStallSignal",
  "planAccountRoute",
  "servedModelProviders",
  "customGateway",
  "agentIsolation",
  "tokenReporting",
  "supportsBackgroundTasks",
  "transcriptShowsRunningTurn",
  "chromeHelper",
] as const satisfies readonly (keyof HarnessCapabilities)[]

export const CLAUDE_CODE_CAPABILITIES: HarnessCapabilities = {
  contextChannel: "append-system-prompt-file",
  initialPromptMustLand: false,
  stopRuntimeOnStartFailure: false,
  resumeContractMustLand: false,
  reapsPrivateDaemonOnStop: false,
  attachmentDelivery: "native",
  nativeManualCompact: true,
  conversationRewind: "transcript-copy",
  paneInputGuard: true,
  transcriptDeliveryReceipt: true,
  hostEffortFlag: false,
  binaryLabel: "Claude Code",
  installHint: "curl -fsSL https://claude.ai/install.sh | bash",
  updateArgs: ["update"],
  npmPackage: "@anthropic-ai/claude-code",
  binaryConfigKey: null,
  launchPreflight: "claude-code-model-minimum",
  workspaceResolution: "claude-project-hash",
  correlatesBySessionId: false,
  answersQuestionByMessage: true,
  askAnswerDelivery: "message",
  runsOnFlyMachine: true,
  overdeckMcp: true,
  skillInvocation: "slash",
  skillMention: "slash",
  conversationSkillApply: "hot-reload",
  startupMenuStallSignal: true,
  planAccountRoute: "by-model",
  servedModelProviders: null,
  customGateway: false,
  agentIsolation: "os-sandbox",
  tokenReporting: "per-request",
  supportsBackgroundTasks: true,
  transcriptShowsRunningTurn: false,
  chromeHelper: true,
}

export const OHMYPI_CAPABILITIES: HarnessCapabilities = {
  contextChannel: "append-system-prompt",
  initialPromptMustLand: false,
  stopRuntimeOnStartFailure: false,
  resumeContractMustLand: false,
  reapsPrivateDaemonOnStop: false,
  attachmentDelivery: "inline-paths",
  nativeManualCompact: false,
  conversationRewind: "none",
  paneInputGuard: false,
  transcriptDeliveryReceipt: false,
  hostEffortFlag: false,
  binaryLabel: "OhMyPi",
  installHint: null,
  updateArgs: null,
  npmPackage: null,
  binaryConfigKey: null,
  launchPreflight: null,
  workspaceResolution: "first-message-only",
  correlatesBySessionId: true,
  answersQuestionByMessage: false,
  askAnswerDelivery: "pi-ask-modal",
  runsOnFlyMachine: false,
  overdeckMcp: false,
  skillInvocation: "sentence",
  skillMention: null,
  conversationSkillApply: null,
  startupMenuStallSignal: false,
  planAccountRoute: null,
  servedModelProviders: null,
  customGateway: true,
  agentIsolation: "none",
  tokenReporting: "swept",
  supportsBackgroundTasks: false,
  transcriptShowsRunningTurn: false,
  chromeHelper: false,
}

/**
 * Pi Coding Agent (PAN-5212). Same launch channel and transcript handling as
 * omp; pi runs on Node, ships on npm, and has no `ask` tool, so a question is
 * plain assistant text answered by message (.pan/pi-vs-omp.md).
 */
export const PI_CAPABILITIES: HarnessCapabilities = {
  ...OHMYPI_CAPABILITIES,
  binaryLabel: "Pi",
  installHint: "npm install -g @earendil-works/pi-coding-agent",
  npmPackage: "@earendil-works/pi-coding-agent",
  askAnswerDelivery: "message",
  conversationRewind: "transcript-copy",
}

export const CODEX_CAPABILITIES: HarnessCapabilities = {
  contextChannel: "developer_instructions",
  initialPromptMustLand: false,
  stopRuntimeOnStartFailure: false,
  resumeContractMustLand: false,
  reapsPrivateDaemonOnStop: false,
  attachmentDelivery: "inline-paths",
  nativeManualCompact: false,
  // PAN-5852 C-1/C-2: thread/revert writes a new rollout segment and a forked thread renders no
  // inherited rows, so the timeline would show the wrong history; a fresh locator does not move a
  // Codex resume either (it follows codex-thread-id). Both actions stay off until that is solved.
  conversationRewind: "none",
  paneInputGuard: false,
  transcriptDeliveryReceipt: false,
  hostEffortFlag: false,
  binaryLabel: "Codex CLI",
  installHint: null,
  updateArgs: ["update"],
  npmPackage: "@openai/codex",
  binaryConfigKey: null,
  launchPreflight: "codex-model-minimum",
  workspaceResolution: "agent-dir",
  correlatesBySessionId: true,
  answersQuestionByMessage: false,
  askAnswerDelivery: "codex-approval",
  runsOnFlyMachine: true,
  overdeckMcp: true,
  skillInvocation: "dollar",
  skillMention: "dollar",
  conversationSkillApply: "restart",
  startupMenuStallSignal: false,
  planAccountRoute: "codex-native",
  servedModelProviders: ["openai"],
  customGateway: false,
  agentIsolation: "write-sandbox",
  tokenReporting: "swept",
  supportsBackgroundTasks: false,
  transcriptShowsRunningTurn: true,
  chromeHelper: false,
}

export const ACP_CAPABILITIES: HarnessCapabilities = {
  contextChannel: "acp-initial-context",
  initialPromptMustLand: true,
  stopRuntimeOnStartFailure: true,
  resumeContractMustLand: false,
  reapsPrivateDaemonOnStop: false,
  attachmentDelivery: "inline-paths",
  nativeManualCompact: false,
  conversationRewind: "fresh-replay",
  paneInputGuard: false,
  transcriptDeliveryReceipt: false,
  hostEffortFlag: false,
  binaryLabel: "Kimi Code CLI",
  installHint: null,
  updateArgs: ["upgrade", "--yes"],
  npmPackage: null,
  binaryConfigKey: "acp.kimi.binaryPath",
  launchPreflight: null,
  workspaceResolution: "agent-dir",
  correlatesBySessionId: true,
  answersQuestionByMessage: false,
  askAnswerDelivery: "message",
  runsOnFlyMachine: false,
  overdeckMcp: true,
  skillInvocation: "sentence",
  skillMention: null,
  conversationSkillApply: null,
  startupMenuStallSignal: false,
  planAccountRoute: null,
  servedModelProviders: null,
  customGateway: false,
  agentIsolation: "none",
  tokenReporting: "not-live",
  supportsBackgroundTasks: false,
  transcriptShowsRunningTurn: true,
  chromeHelper: false,
}

export const KIMI_CODE_CAPABILITIES: HarnessCapabilities = {
  contextChannel: "initial-message-envelope",
  initialPromptMustLand: true,
  stopRuntimeOnStartFailure: true,
  resumeContractMustLand: true,
  reapsPrivateDaemonOnStop: false,
  attachmentDelivery: "inline-paths",
  nativeManualCompact: false,
  // PAN-5852 F-1: a resume follows the kimi-session-id pointer, not the conversation locator, so a
  // fresh-replay rewind would silently resume the discarded turns. Off until the pointer is moved.
  conversationRewind: "none",
  paneInputGuard: false,
  transcriptDeliveryReceipt: false,
  hostEffortFlag: false,
  binaryLabel: "Kimi Code CLI",
  installHint: null,
  updateArgs: ["upgrade", "--yes"],
  npmPackage: null,
  binaryConfigKey: "kimiCode.binaryPath",
  launchPreflight: null,
  workspaceResolution: "first-message-only",
  correlatesBySessionId: true,
  answersQuestionByMessage: false,
  askAnswerDelivery: "message",
  runsOnFlyMachine: false,
  overdeckMcp: false,
  skillInvocation: "sentence",
  skillMention: null,
  conversationSkillApply: null,
  startupMenuStallSignal: false,
  planAccountRoute: null,
  servedModelProviders: null,
  customGateway: false,
  agentIsolation: "none",
  tokenReporting: "not-live",
  supportsBackgroundTasks: false,
  transcriptShowsRunningTurn: false,
  chromeHelper: false,
}

export const OPENCODE_CAPABILITIES: HarnessCapabilities = {
  contextChannel: "acp-initial-context",
  initialPromptMustLand: true,
  stopRuntimeOnStartFailure: true,
  resumeContractMustLand: false,
  reapsPrivateDaemonOnStop: false,
  attachmentDelivery: "inline-paths",
  nativeManualCompact: false,
  conversationRewind: "fresh-replay",
  paneInputGuard: false,
  transcriptDeliveryReceipt: false,
  hostEffortFlag: true,
  binaryLabel: "OpenCode",
  installHint: null,
  updateArgs: ["upgrade"],
  npmPackage: "opencode-ai",
  binaryConfigKey: null,
  launchPreflight: null,
  workspaceResolution: "agent-dir",
  correlatesBySessionId: true,
  answersQuestionByMessage: false,
  askAnswerDelivery: "message",
  runsOnFlyMachine: false,
  overdeckMcp: true,
  skillInvocation: "sentence",
  skillMention: null,
  conversationSkillApply: null,
  startupMenuStallSignal: false,
  planAccountRoute: null,
  servedModelProviders: null,
  customGateway: false,
  agentIsolation: "none",
  tokenReporting: "not-live",
  supportsBackgroundTasks: false,
  transcriptShowsRunningTurn: true,
  chromeHelper: false,
}

export const GROK_CAPABILITIES: HarnessCapabilities = {
  ...OPENCODE_CAPABILITIES,
  binaryLabel: "Grok Build",
  installHint: "curl -fsSL https://x.ai/cli/install.sh | bash",
  updateArgs: ["update"],
  npmPackage: "@xai-official/grok",
}

export const ANTIGRAVITY_CAPABILITIES: HarnessCapabilities = {
  ...OPENCODE_CAPABILITIES,
  binaryLabel: "Antigravity CLI",
  installHint: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  updateArgs: ["update"],
  npmPackage: null,
  // Overdeck gives Antigravity its own data folder, which holds no skills (PAN-7868).
  skillInvocation: null,
}

export const MUSE_CAPABILITIES: HarnessCapabilities = {
  contextChannel: "append-system-prompt-file",
  initialPromptMustLand: false,
  stopRuntimeOnStartFailure: true,
  resumeContractMustLand: false,
  reapsPrivateDaemonOnStop: false,
  attachmentDelivery: "inline-paths",
  nativeManualCompact: false,
  conversationRewind: "none",
  paneInputGuard: false,
  transcriptDeliveryReceipt: false,
  hostEffortFlag: false,
  binaryLabel: "Muse Code",
  installHint: null,
  updateArgs: null,
  npmPackage: null,
  binaryConfigKey: null,
  launchPreflight: null,
  workspaceResolution: "first-message-only",
  correlatesBySessionId: true,
  answersQuestionByMessage: false,
  askAnswerDelivery: "message",
  runsOnFlyMachine: false,
  overdeckMcp: false,
  skillInvocation: "sentence",
  skillMention: null,
  conversationSkillApply: null,
  startupMenuStallSignal: false,
  planAccountRoute: null,
  servedModelProviders: null,
  customGateway: false,
  agentIsolation: "harness-default",
  tokenReporting: "not-live",
  supportsBackgroundTasks: false,
  transcriptShowsRunningTurn: false,
  chromeHelper: false,
}

export const PRIME_AGENT_CAPABILITIES: HarnessCapabilities = {
  contextChannel: "prime-agent-append-system-prompt",
  initialPromptMustLand: true,
  stopRuntimeOnStartFailure: true,
  resumeContractMustLand: false,
  reapsPrivateDaemonOnStop: true,
  attachmentDelivery: "inline-paths",
  nativeManualCompact: false,
  conversationRewind: "none",
  paneInputGuard: false,
  transcriptDeliveryReceipt: false,
  hostEffortFlag: false,
  binaryLabel: "Prime Agent",
  installHint: null,
  updateArgs: null,
  npmPackage: null,
  binaryConfigKey: null,
  launchPreflight: null,
  workspaceResolution: "first-message-only",
  correlatesBySessionId: true,
  answersQuestionByMessage: false,
  askAnswerDelivery: "message",
  runsOnFlyMachine: false,
  overdeckMcp: false,
  skillInvocation: "sentence",
  skillMention: null,
  conversationSkillApply: null,
  startupMenuStallSignal: false,
  planAccountRoute: null,
  servedModelProviders: null,
  customGateway: false,
  agentIsolation: "none",
  tokenReporting: "not-live",
  supportsBackgroundTasks: false,
  transcriptShowsRunningTurn: false,
  chromeHelper: false,
}
