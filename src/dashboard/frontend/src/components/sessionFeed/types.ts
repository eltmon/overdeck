import type { IssueId, LaneActivity, RuntimeName } from '@overdeck/contracts';

/** One row of `GET /api/conversations` (the enriched list), as far as the feed reads it. */
export interface ConversationFeedRow {
  id: number;
  name: string;
  createdAt: string;
  lastAttachedAt: string | null;
  /** PAN-1556: transcript JSONL mtime — bumps on every message, unlike lastAttachedAt. */
  lastActivityAt?: string | null;
  issueId: string | null;
  cwd?: string | null;
  title?: string | null;
  harness?: 'claude-code' | 'pi' | 'ohmypi' | 'codex' | 'acp' | 'kimi-code' | 'opencode' | 'muse' | 'prime-agent' | 'grok' | 'antigravity' | null;
  archivedAt?: string | null;
  messageCount?: number;
  status?: 'active' | 'ended' | null;
  endedAt?: string | null;
  sessionAlive?: boolean;
  isWorking?: boolean;
  pendingInputCount?: number;
  /** PAN-1577: explicit project assignment override. Null = fall back to deriving the project from cwd. */
  projectKey?: string | null;
  spawnError?: string | null;
  /** PAN-4223: legacy id of the launching (lane) or source (successor) conversation. Null = root. */
  parentConversationId?: number | null;
  parentConversationName?: string | null;
  /** PAN-4223: gauntlet lane facts; null unless the row is a lane. */
  gauntletRun?: string | null;
  laneKey?: string | null;
  laneRole?: 'builder' | 'critic' | 'verifier' | 'play' | 'orchestrator' | null;
  laneIteration?: number | null;
  laneReport?: { seq: number; at: string; status: 'done' | 'blocked' | 'failed'; verdict?: string | null } | null;
  /** PAN-4223 D26: legacy id of the builder row a critic or verifier lane judges. */
  criticOfConversationId?: number | null;
}

export interface SessionFeedEntryBase {
  id: string;
  timestamp: string;
  workspaceId: string | null;
  issueId: IssueId | null;
}

export interface ConversationSessionFeedEntry extends SessionFeedEntryBase {
  kind: 'conversation';
  conversationId: number;
  conversationName: string;
  agent: string;
  /** The conversation's harness (legacy `pi` normalized); OpenCode and Grok Build share the `acp` feed kind (PAN-5078). */
  harness?: RuntimeName;
  lastMessageDate: string;
  lastMessageSnippet: string;
  messageCount?: number;
  threadLabel?: string;
  threadIsPrimary?: boolean;
  /** Recency timestamp (lastActivityAt ?? lastAttachedAt ?? createdAt). */
  recencyAt: string;
  /** Which fact `timestamp` records. */
  timestampLabel: 'started' | 'ended';
  sessionAlive: boolean;
  /** FR-5 derived status dot. */
  agentState: 'active' | 'waiting' | 'idle';
  projectKey: string | null;
}

export interface GauntletRunLane {
  id: number;
  name: string;
  key: string;
  role: 'builder' | 'critic' | 'verifier' | 'play' | 'orchestrator';
  iteration: number | null;
  activity: LaneActivity;
  report: { status: string; at: string; verdict: string | null } | null;
  criticOfConversationId: number | null;
  createdAt: string;
}

/**
 * PAN-4301: one card per gauntlet run — the lanes sharing (projectKey, gauntletRun).
 * `id` is `gauntlet-run:<projectKey ?? '-'>:<run>`; `timestamp` = `latest.at`;
 * `issueId` and `workspaceId` are null.
 */
export interface GauntletRunSessionFeedEntry extends SessionFeedEntryBase {
  kind: 'gauntlet_run';
  run: string;
  projectKey: string | null;
  orchestratorName: string | null;
  orchestratorTitle: string | null;
  countsLine: string;
  state: 'needs-you' | 'failed' | 'working' | 'idle' | 'stopped';
  latest: { text: string; at: string };
  /** Ordered per FR-12. */
  lanes: GauntletRunLane[];
  laneConversationIds: number[];
  anyAlive: boolean;
}
