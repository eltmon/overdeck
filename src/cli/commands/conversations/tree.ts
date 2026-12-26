/**
 * pan conversations tree [conv] — print a conversation and everything it
 * started (PAN-6966): child conversations through `/clear`, handoff, critic,
 * parent and starter links, the workers they spawned, linked-machine entries,
 * the issues they own or launched, and their pull requests.
 *
 * Read-only, and it works with the dashboard down: it reads the local database,
 * worker directories, remote-lane records, PR links and Claude Code
 * transcripts directly. The scope rule is the pure
 * `lib/conversations/conversation-scope-tree.ts`. `/pan-catch-up` builds on
 * the `--json` contract, whose field names are fixed.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { HarnessTranscriptKind, PullRequestLink, PullRequestLinkSource, PullRequestState } from '@overdeck/contracts';

import { exitCli } from '../../exit.js';
import { readApprovalWaits } from '../../approval-waits.js';
import { livenessLabel } from '../worker.js';
import { isAlive as livenessIsAlive, type LivenessVerdict } from '../../../lib/agents/liveness.js';
import { agentsRoot } from '../../../lib/agents/worker/ids.js';
import { listWorkers, type WorkerListing } from '../../../lib/agents/worker/list.js';
import { listRemoteStandIns, type RemoteStandIn } from '../../../lib/agents/worker/remote-standin.js';
import {
  collectTreeConversations,
  collectTreeIssues,
  collectTreeWorkers,
  conversationParentKeys,
  type ScopeRelation,
  type ScopeTreeRow,
} from '../../../lib/conversations/conversation-scope-tree.js';
import { resolveCurrentConversation } from '../../../lib/conversations/current.js';
import { readTranscriptLaunches } from '../../../lib/conversations/transcript-launches.js';
import {
  resolveConversationTranscript,
  type ConversationTranscriptResolution,
  type ConversationTranscriptStatus,
} from '../../../lib/conversations/transcript-path.js';
import { listRemoteLanes, type RemoteLane } from '../../../lib/lanes/remote-lanes.js';
import { listPullRequestLinksForConversations } from '../../../lib/overdeck/conversation-pull-requests.js';
import { listScopeTreeRows } from '../../../lib/overdeck/conversation-tree-rows.js';
import { getConversationById, type LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { getHarnessBehavior } from '../../../lib/runtimes/behavior.js';
import type { HarnessName } from '../../../lib/runtimes/types.js';

export interface TreeCliDeps {
  rows: () => ScopeTreeRow[];
  current: () => Promise<{ id: number } | null>;
  conversation: (id: number) => LegacyConversation | null;
  workers: () => Promise<WorkerListing[]>;
  standIns: () => Promise<Array<{ localId: string; standIn: RemoteStandIn }>>;
  remoteLanes: (parentName: string) => Promise<RemoteLane[]>;
  prLinks: (names: readonly string[]) => Map<string, PullRequestLink[]>;
  transcript: (cwd: string, sessionId: string | null) => ConversationTranscriptResolution;
  launches: (path: string) => Promise<string[]>;
  agentExists: (agentId: string) => boolean;
  isAlive: (id: string) => Promise<LivenessVerdict>;
  /** PAN-7057: who waits for approval, by conversation name or agent id. */
  approvalWaits: () => Promise<ReadonlyMap<string, string>>;
  log: (line: string) => void;
  error: (line: string) => void;
}

type ConversationState = 'active' | 'ended' | 'archived';
type AgentState = 'running' | 'stopped' | 'unknown';

export interface TreeJsonConversation {
  id: number;
  name: string;
  title: string | null;
  state: ConversationState;
  /** "waiting for approval, 22 h" while a tool call waits for permission: mid-turn, not finished. */
  approvalWait: string | null;
  system: boolean;
  relation: ScopeRelation;
  self: boolean;
  treeParent: string | null;
  depth: number;
  harness: string | null;
  cwd: string;
  projectKey: string | null;
  issueId: string | null;
  laneKey: string | null;
  laneRole: string | null;
  transcript: { status: ConversationTranscriptStatus | 'not-scanned'; path: string | null };
  launchedIssues: string[];
}

export interface TreeJsonWorker {
  id: string;
  parentId: string | null;
  issueId: string | null;
  name: string | null;
  state: AgentState;
  approvalWait: string | null;
  latestReport: { seq: number; status: string; at: string } | null;
}

export interface TreeJsonLinked {
  kind: 'remote-lane' | 'remote-worker';
  name: string;
  environmentId: string;
  label: string;
  parent: string | null;
}

export interface TreeJson {
  root: { id: number; name: string };
  conversations: TreeJsonConversation[];
  workers: TreeJsonWorker[];
  linked: TreeJsonLinked[];
  issues: Array<{
    id: string;
    sources: Array<{ kind: 'conversation' | 'worker' | 'launched'; node: string }>;
    agent: { id: string; state: AgentState } | null;
  }>;
  pullRequests: Array<{
    conversation: string;
    url: string;
    repository: string;
    number: number;
    source: PullRequestLinkSource;
    state: PullRequestState | null;
  }>;
  missing: Array<{ from: string; field: 'clearedToConvId' | 'handoffTargetConvId'; targetId: string }>;
  warnings: Array<{ kind: 'cycle'; name: string; via: string }>;
}

const CURRENT_TARGETS = new Set(['self', 'current', '.']);

/** Transcript kinds the launch scan reads (Claude Code JSONL only; PAN-4562 table, not a harness branch). */
const SCANS_LAUNCHES: Record<HarnessTranscriptKind, boolean> = {
  'claude-jsonl': true,
  'ohmypi-jsonl': false,
  'codex-rollout-jsonl': false,
  'acp-jsonl': false,
  'kimi-wire-jsonl': false,
  'muse-jsonl': false,
  'prime-agent-jsonl': false,
};

function defaultDeps(): TreeCliDeps {
  return {
    rows: listScopeTreeRows,
    current: resolveCurrentConversation,
    conversation: getConversationById,
    workers: () => listWorkers(),
    standIns: listRemoteStandIns,
    remoteLanes: (parentName) => listRemoteLanes({ parentName }),
    prLinks: listPullRequestLinksForConversations,
    transcript: resolveConversationTranscript,
    launches: readTranscriptLaunches,
    agentExists: (agentId) => existsSync(join(agentsRoot(), agentId)),
    isAlive: (id) => livenessIsAlive(id),
    approvalWaits: () => readApprovalWaits(),
    log: (line) => console.log(line),
    error: (line) => console.error(line),
  };
}

function conversationState(row: ScopeTreeRow): ConversationState {
  if (row.archivedAt !== null) return 'archived';
  return row.status === 'active' ? 'active' : 'ended';
}

async function agentState(deps: TreeCliDeps, id: string): Promise<AgentState> {
  return livenessLabel(await deps.isAlive(id)) as AgentState;
}

export async function buildTreeOutput(
  target: string | undefined,
  deps: TreeCliDeps,
): Promise<{ code: number; json?: TreeJson }> {
  const rows = deps.rows();
  let root: ScopeTreeRow | undefined;
  if (target === undefined || CURRENT_TARGETS.has(target)) {
    const current = await deps.current();
    if (!current) {
      deps.error('Could not determine the current conversation; pass <conv>.');
      return { code: 1 };
    }
    root = rows.find((row) => row.number === current.id);
    if (!root) {
      deps.error(`No conversation found for "${current.id}".`);
      return { code: 2 };
    }
  } else {
    root = /^\d+$/.test(target)
      ? rows.find((row) => row.number === Number(target))
      : rows.find((row) => row.name === target);
    if (!root) {
      deps.error(`No conversation found for "${target}".`);
      return { code: 2 };
    }
  }

  const tree = collectTreeConversations(root.uuid, rows);
  const waits = await deps.approvalWaits();
  const conversations: TreeJsonConversation[] = [];
  const keys: string[] = [];
  for (const node of tree.conversations) {
    const { row } = node;
    const record = deps.conversation(row.number);
    const claudeSessionId = record?.claudeSessionId ?? null;
    keys.push(...conversationParentKeys({ name: row.name, tmuxSession: record?.tmuxSession ?? row.tmuxSession, claudeSessionId }));
    let transcript: TreeJsonConversation['transcript'] = { status: 'not-scanned', path: null };
    let launchedIssues: string[] = [];
    if (SCANS_LAUNCHES[getHarnessBehavior(row.harness as HarnessName | null).transcriptKind]) {
      transcript = deps.transcript(row.cwd, claudeSessionId);
      if (transcript.status === 'ok' && transcript.path) launchedIssues = await deps.launches(transcript.path);
    }
    conversations.push({
      id: row.number,
      name: row.name,
      title: row.title,
      state: conversationState(row),
      approvalWait: conversationState(row) === 'active' ? waits.get(row.name) ?? null : null,
      system: !/^\d{8}-/.test(row.name),
      relation: node.relation,
      self: node.self,
      treeParent: node.treeParent,
      depth: node.depth,
      harness: row.harness,
      cwd: row.cwd,
      projectKey: row.projectKey,
      issueId: row.issueId,
      laneKey: row.laneKey,
      laneRole: row.laneRole,
      transcript: { status: transcript.status, path: transcript.path },
      launchedIssues,
    });
  }

  const listings = (await deps.workers()).map((listing) => ({
    id: listing.id,
    parentId: listing.facts?.parentId ?? null,
    issueId: listing.facts?.issueId ?? null,
    name: listing.facts?.name ?? null,
    latestReport: listing.latestReport,
  }));
  const treeWorkers = collectTreeWorkers(keys, listings);
  const workers: TreeJsonWorker[] = [];
  for (const worker of treeWorkers) {
    workers.push({
      id: worker.id,
      parentId: worker.parentId,
      issueId: worker.issueId,
      name: worker.name,
      state: await agentState(deps, worker.id),
      approvalWait: waits.get(worker.id) ?? null,
      latestReport: worker.latestReport
        ? { seq: worker.latestReport.seq, status: worker.latestReport.status, at: worker.latestReport.at }
        : null,
    });
  }

  const linked: TreeJsonLinked[] = [];
  for (const conv of conversations) {
    for (const lane of await deps.remoteLanes(conv.name)) {
      linked.push({
        kind: 'remote-lane',
        name: lane.facts.name,
        environmentId: lane.facts.environmentId,
        label: lane.facts.label,
        parent: lane.facts.parentName,
      });
    }
  }
  const standInParents = new Set([...keys, ...workers.map((worker) => worker.id.toLowerCase())]);
  for (const { localId, standIn } of await deps.standIns()) {
    if (standIn.parentId === null || !standInParents.has(standIn.parentId.toLowerCase())) continue;
    linked.push({
      kind: 'remote-worker',
      name: localId,
      environmentId: standIn.environmentId,
      label: standIn.label,
      parent: standIn.parentId,
    });
  }

  const issues: TreeJson['issues'] = [];
  for (const issue of collectTreeIssues({ conversations, workers })) {
    const agentId = `agent-${issue.id.toLowerCase()}`;
    issues.push({
      ...issue,
      agent: deps.agentExists(agentId) ? { id: agentId, state: await agentState(deps, agentId) } : null,
    });
  }

  const names = conversations.map((conv) => conv.name);
  const links = deps.prLinks(names);
  const pullRequests: TreeJson['pullRequests'] = [];
  for (const name of names) {
    for (const link of links.get(name) ?? []) {
      if (link.dismissedAt !== null) continue;
      pullRequests.push({
        conversation: name,
        url: link.url,
        repository: link.repository,
        number: link.number,
        source: link.source,
        state: link.snapshot?.state ?? null,
      });
    }
  }

  return {
    code: 0,
    json: {
      root: { id: root.number, name: root.name },
      conversations,
      workers,
      linked,
      issues,
      pullRequests,
      missing: tree.missing,
      warnings: tree.warnings,
    },
  };
}

function printSection(log: (line: string) => void, heading: string, lines: string[]): void {
  if (lines.length === 0) return;
  log('');
  log(heading);
  for (const line of lines) log(`  ${line}`);
}

function printTree(json: TreeJson, log: (line: string) => void): void {
  for (const conv of json.conversations) {
    log(`${'  '.repeat(conv.depth)}#${conv.id} ${conv.name} [${conv.approvalWait ? `${conv.state}, ${conv.approvalWait}` : conv.state}] ${conv.relation} — ${conv.title ?? '(untitled)'}`);
  }
  printSection(log, 'Workers', json.workers.map((worker) =>
    `${worker.id} [${worker.approvalWait ? `${worker.state}, ${worker.approvalWait}` : worker.state}] parent ${worker.parentId ?? '—'}${worker.latestReport ? `, last report ${worker.latestReport.status}` : ''}`));
  printSection(log, 'Linked (not read)', json.linked.map((entry) =>
    `${entry.kind} ${entry.name} on ${entry.label} (parent ${entry.parent ?? '—'})`));
  printSection(log, 'Issues', json.issues.map((issue) =>
    `${issue.id} (${issue.sources.map((source) => `${source.kind} ${source.node}`).join(', ')})${issue.agent ? ` agent ${issue.agent.id} [${issue.agent.state}]` : ''}`));
  printSection(log, 'Pull requests', json.pullRequests.map((pr) =>
    `${pr.url} [${pr.state ?? 'unknown'}] ${pr.source} via ${pr.conversation}`));
  printSection(log, 'Missing', json.missing.map((entry) => `${entry.from}.${entry.field} → ${entry.targetId}`));
  printSection(log, 'Warnings', json.warnings.map((warning) => `${warning.kind}: ${warning.name} (via ${warning.via}) is an ancestor; left out`));
}

export async function treeAction(
  target: string | undefined,
  opts: { json?: boolean },
  overrides: Partial<TreeCliDeps> = {},
): Promise<void> {
  const deps = { ...defaultDeps(), ...overrides };
  const result = await buildTreeOutput(target, deps);
  if (result.code !== 0 || !result.json) return exitCli(result.code);
  if (opts.json) deps.log(JSON.stringify(result.json, null, 2));
  else printTree(result.json, deps.log);
}
