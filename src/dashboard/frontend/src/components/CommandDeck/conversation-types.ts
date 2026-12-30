/**
 * The conversation list row type (`GET /api/conversations`), shared by the
 * list, its rows and their mutations. ConversationList re-exports it for its
 * existing importers.
 */
import type { ConversationChangeTotals, LinkedConversationFields, PullRequestLink, WorkedIssue } from '@overdeck/contracts';
import type { ContextUsage } from '../chat/chat-types';

/** PAN-4650 D-4650-3: the fields a linked row (owned by another machine) carries. */
type LinkedRowFields = Partial<Omit<LinkedConversationFields, 'origin'>> & {
  gitOrigin?: string | null;
  pullable?: boolean;
  /** When the saved copy of a linked row was last settled. */
  savedCopyAt?: string | null;
  /** Where the owner pulled this conversation from (finds a released copy's continuation). */
  pulledFrom?: { environmentId: string; nativeSessionId: string } | null;
};

/** PAN-8132: what a conversation waits for before it starts (`conversation-setup-store.ts` on the server). */
export interface SetupWait {
  blocker: 'tools' | 'coding-agent' | 'sign-in';
  agent: 'claude' | 'codex' | 'pi' | 'opencode' | null;
  since: string;
}

export interface Conversation extends LinkedRowFields {
  id: number;
  name: string;
  tmuxSession: string;
  status: 'active' | 'ended';
  cwd: string;
  issueId: string | null;
  /** PAN-7562: the issues it worked on, newest evidence first. Absent when there is none, and from an older machine. */
  workedIssues?: readonly WorkedIssue[];
  createdAt: string;
  endedAt: string | null;
  lastAttachedAt: string | null;
  /** Transcript mtime from the list enrichment. Null until a transcript exists. */
  lastActivityAt?: string | null;
  sessionAlive: boolean;
  /** PAN-4268: where Claude Code sends typed input, read from its agent selector. Absent when not checked. */
  inputTarget?: 'main' | { subagent: string } | 'unknown';
  isWorking?: boolean;
  /** Tool name currently executing (e.g. "Bash", "Read"). Null when idle or not in a tool call. */
  currentTool?: string | null;
  runningBackgroundTaskCount?: number; // PAN-7020: running background Bash tasks (live Claude Code rows)
  /** Transcript mtime when an ACP turn has remained open without activity for five minutes. */
  stalledSince?: string | null;
  isFavorited?: boolean;
  /** Absolute path to the Claude Code JSONL session file. Null until discovered. Legacy fallback. */
  sessionFile?: string | null;
  /** Claude Code session UUID. Immutable for the lifetime of the conversation. */
  claudeSessionId?: string | null;
  /** Human-readable title, auto-set from first message. Null until first message sent. */
  title?: string | null;
  /** How the title was set: 'auto', 'ai', or 'manual'. */
  titleSource?: 'auto' | 'ai' | 'manual' | null;
  /** Original auto-generated title seed. */
  titleSeed?: string | null;
  /** Cached total cost in USD (cache-discount aware). */
  totalCost?: number;
  /** Cached total token throughput (input + output + cache read/write). */
  totalTokens?: number;
  /** Model used for this conversation. Null until backfilled from session file. */
  model?: string | null;
  /** Harness used to spawn this conversation. */
  harness?: 'claude-code' | 'pi' | 'ohmypi' | 'codex' | 'acp' | 'kimi-code' | 'opencode' | 'muse' | 'prime-agent' | 'grok' | 'antigravity' | null;
  /** Effort level used when spawning this conversation. */
  effort?: string | null;
  /** Async fork provisioning status. Null = not a fork or completed. */
  forkStatus?: string | null;
  /** Error message when forkStatus='failed'. */
  forkError?: string | null;
  /** Error message when background spawn failed (quota, auth, etc.). Null = spawned OK. */
  spawnError?: string | null;
  /** PAN-8132: the first message is kept until this is out of the way. Absent when nothing is. */
  setupWait?: SetupWait;
  /** PAN-8132: setup is done and the session is on its way up, however old the row is. */
  startingAfterSetup?: boolean;
  /** True when a Overdeck-native compaction is actively running for this conversation. */
  compacting?: boolean;
  /** Delivery method: auto (try channels, fallback tmux), channels (strict), tmux (always tmux). */
  deliveryMethod?: 'auto' | 'channels' | 'tmux' | 'supervisor' | null;
  contextUsage?: ContextUsage | null;
  /** Agent-authored handoff document path for handoff-fork targets. */
  handoffDocPath?: string | null;
  /** Target conversation id created from this source's handoff. */
  handoffTargetConvId?: number | null;
  /** Reason a requested handoff fork downgraded to summary mode. */
  forkFallbackReason?: string | null;
  /** PAN-1458: if this conv was cleared via Claude Code's /clear, the sibling conv that continues it. */
  clearedToConvId?: number | null;
  /** PAN-5293 F-D15: the last 24 h's file-change totals (absent when nothing changed). */
  changeTotals?: ConversationChangeTotals;
  /** PAN-1523: current git branch at cwd, null when cwd is not a git repo. */
  branch?: string | null;
  /** PAN-1523: true when cwd is a secondary git worktree (not the primary checkout). */
  isWorktree?: boolean;
  /** PAN-3822: the effective linked pull request (explicit before branch-detected), from its stored snapshot. */
  pullRequest?: PullRequestLink | null;
  /** PAN-3822: number of live (non-dismissed) pull-request links. */
  pullRequestCount?: number;
  /** PAN-4657: the earliest nextRunAt among this conversation's enabled schedules, null if none. */
  nextScheduledRunAt?: string | null;
  /** PAN-4657: number of enabled schedules on this conversation. */
  scheduleCount?: number;
  /** PAN-4639: operator triage state. Null/absent = not settled / not snoozed. */
  settledAt?: string | null;
  settleReason?: 'manual' | 'merge' | 'idle' | null;
  /** PAN-7712: on a root that a merge settled, the pull request that finished last before that. */
  settledPullRequest?: { number: number; url: string; state: 'merged' | 'closed' } | null;
  snoozedUntil?: string | null;
  /** PAN-7712: a merged issue of this thread needs a person. Only on a root that is not settled. */
  issueNeed?: { issueId: string; text: string; details: string };
  /** PAN-4653: per-conversation auto-settle-on-merge override. Absent = inherit. */
  autoSettleOverride?: 'on' | 'off' | 'inherit';
  /** PAN-1520 — unified pending-input surfaces (same shape as AgentSnapshot). */
  pendingInputCount?: number;
  pendingInputKinds?: ReadonlyArray<string>;
  approvalWaitingSince?: string; // PAN-7057: a tool call has waited for permission since then
  pendingAskUserQuestion?: {
    toolUseId: string;
    askedAt: string;
    questions: ReadonlyArray<{
      question: string;
      header?: string;
      multiSelect?: boolean;
      options: ReadonlyArray<{ label: string; description?: string }>;
    }>;
  };
  /** True when this conversation had activity but its transcript file no longer
   *  exists on disk — its history was lost (e.g. 2026-07-05 conv-* dir cleanup). */
  transcriptMissing?: boolean;
  /** True when the live session is parked on a boot-blocking TUI screen (Claude
   *  first-run onboarding, trust dialog) that only the terminal can answer. */
  needsTerminal?: boolean;
  /** PAN-7006: the first message was delivered but no turn started (no transcript
   *  after the grace period); the text may sit unsent in the composer. */
  firstMessageUnsent?: boolean;
  /** The error that ended the newest turn. PAN-7429: `signInRun` = Codex messages that wait since an expired sign-in, once a newer one exists. */
  providerError?: { message: string; at: string; signInRun?: { messageCount: number | null; workMayHaveBegun: boolean } } | null;
  /** PAN-7135: something new since the operator last looked, or marked unread by hand. */
  unread?: boolean;
  /** PAN-7135: the operator chose **Mark as unread**; opening the conversation clears it. */
  markedUnread?: boolean;
  /** PAN-7670: answers to the operator's questions that were not on screen yet. Absent until the server has counted. */
  newAnswerCount?: number;
  /** PAN-4223: legacy id of the launching (lane) or source (successor) conversation. Null = root. */
  parentConversationId?: number | null;
  parentConversationName?: string | null;
  originalParentConversationUuid?: string | null;
  originalParentConversationId?: number | null;
  originalParentLabel?: string | null;
  directSuccessorCount?: number;
  /** PAN-7110 D-7: archived direct children; the archived line opens them on demand. */
  archivedChildCount?: number;
  /** PAN-4223: gauntlet lane facts; null unless the row is a lane. */
  gauntletRun?: string | null;
  laneKey?: string | null;
  laneRole?: 'builder' | 'critic' | 'verifier' | 'play' | 'orchestrator' | null;
  laneIteration?: number | null;
  laneReport?: { seq: number; at: string; status: 'done' | 'blocked' | 'failed'; verdict?: string | null } | null;
  /** PAN-4223 D26: legacy id of the builder row a critic or verifier lane judges. */
  criticOfConversationId?: number | null;
  /** Critic and verifier lanes: the verdict, or `pending` before a done report. */
  laneVerdict?: { value: string; defects: number | null } | null;
  /** Builder lanes: the newest critic verdict for this iteration. */
  laneLatestVerdict?: { value: string; defects: number | null; criticId: number | null; criticRoute: string } | null;
  /** PAN-1990: the projects/workspaces registry row this conversation belongs to. Null for pre-migration rows. */
  workspaceId?: string | null;
  /** PAN-1577: explicit project assignment override. Null = fall back to deriving the project from cwd. */
  projectKey?: string | null;
  /** PAN-6825: who started the conversation; absent reads as unknown. */
  startedBy?: 'operator' | 'agent' | 'pipeline' | 'unknown';
  /** PAN-4436: 'vault' = a read-only Session Vault browse copy owned by another machine; PAN-4650: 'linked' = a live row another machine owns. */
  origin?: 'local' | 'vault' | 'linked';
  /** PAN-4436: the owning machine's label for a browse copy. */
  vaultOwnerLabel?: string | null;
  /** PAN-4447: this row's native file moved to another machine, or saved a local P-6 fork of a record another machine now owns. Null for a vault browse row or when neither applies. */
  vaultContinuity?:
    | { kind: 'continued-elsewhere'; vaultId: string; ownerLabel: string }
    | { kind: 'forked-locally'; forkVaultId: string; parentVaultId: string; parentOwnerLabel: string }
    | null;
}

export type VaultContinuity = NonNullable<Conversation['vaultContinuity']>;
