/**
 * From a transcript to its conversation, and from an indexed session id to its
 * transcript (PAN-2649).
 *
 * Only Claude conversations store the session id that search uses as their
 * locator. The transcripts of the other harnesses lie in the conversation's agent
 * folder, whose name is its terminal session; Kimi writes to its own folder, by
 * working directory.
 */
import { access } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';

import { runDashboardDbJob } from '../../dashboard/server/services/dashboard-db-task.js';
import { readKimiSessionId, resolveKimiWirePath } from '../agents/transcript-resolver.js';
import { getConversationSearchConfig } from '../config-yaml.js';
import type { ChunkSearchJobResult, LiveConversationSession } from '../conversation-search/chunk-search-jobs.js';
import { isClaudeSessionId, sessionIdFromPath, transcriptKindOfPath } from '../conversation-search/transcript-paths.js';
import { getOverdeckHome } from '../paths.js';
import { kimiWorkDirKey } from '../runtimes/storage/kimi-code.js';
import { findClaudeSessionFileById } from './claude-session-file-search.js';
import {
  listConversationsOfHarness,
  resolveConversationsByAgentFolders,
  resolveConversationsByClaudeSessionIds,
  type ConversationBatchLookupRow,
} from './conversation-batch-lookup.js';

export interface TranscriptRef {
  sessionId: string;
  parentSessionId?: string | null;
  filePath?: string;
}

function agentFolderOf(filePath: string): string | null {
  const root = join(getOverdeckHome(), 'agents') + sep;
  return filePath.startsWith(root) ? filePath.slice(root.length).split(sep)[0]! : null;
}

/**
 * The conversations that own these Kimi transcripts, by path. A conversation with a recorded session
 * owns only that one. One without shows the newest session of its folder, so it gets that one unless
 * another conversation recorded it.
 */
async function resolveKimiConversations(paths: ReadonlySet<string>): Promise<Map<string, ConversationBatchLookupRow>> {
  const results = new Map<string, ConversationBatchLookupRow>();
  if (paths.size === 0) return results;
  // <bucket of the working directory>/<session id>/agents/main/<file>
  const buckets = new Set([...paths].map((path) => basename(dirname(dirname(dirname(dirname(path)))))));
  const candidates = listConversationsOfHarness('kimi-code').filter(({ row }) => buckets.has(kimiWorkDirKey(row.cwd)));
  const recorded = await Promise.all(candidates.map(({ tmuxSession }) => readKimiSessionId(tmuxSession)));
  const claim = (path: string | null | undefined, row: ConversationBatchLookupRow) => {
    if (path && paths.has(path) && !results.has(path)) results.set(path, row);
  };
  const pathOf = new Map([...paths].map((path) => [sessionIdFromPath(path), path]));
  candidates.forEach(({ row }, index) => { if (recorded[index]) claim(pathOf.get(recorded[index]), row); });
  const withoutRecord = candidates.filter((_, index) => !recorded[index]);
  const shown = await Promise.all(withoutRecord.map(({ tmuxSession, row }) => resolveKimiWirePath(tmuxSession, { workspaceOverride: row.cwd })));
  withoutRecord.forEach(({ row }, index) => claim(shown[index], row));
  return results;
}

/** The conversation of each transcript, by root session id. A transcript without a conversation is absent. */
export async function resolveConversationsForTranscripts(transcripts: readonly TranscriptRef[]): Promise<Map<string, ConversationBatchLookupRow>> {
  const folderOf = new Map<string, string>();
  const kimiPathOf = new Map<string, string>();
  const roots = new Set<string>();
  for (const { sessionId, parentSessionId, filePath } of transcripts) {
    const root = parentSessionId ?? sessionId;
    roots.add(root);
    if (!filePath) continue;
    const folder = agentFolderOf(filePath);
    if (folder) folderOf.set(root, folder);
    else if (transcriptKindOfPath(filePath) === 'kimi-wire-jsonl') kimiPathOf.set(root, filePath);
  }

  const byFolder = folderOf.size > 0 ? resolveConversationsByAgentFolders([...folderOf.values()]) : new Map<string, ConversationBatchLookupRow>();
  const byKimiPath = await resolveKimiConversations(new Set(kimiPathOf.values()));
  const results = new Map<string, ConversationBatchLookupRow>();
  for (const root of roots) {
    const row = byFolder.get(folderOf.get(root) ?? '') ?? byKimiPath.get(kimiPathOf.get(root) ?? '');
    if (row) results.set(root, row);
  }
  const rest = [...roots].filter((root) => !results.has(root));
  if (rest.length > 0) for (const [root, row] of resolveConversationsByClaudeSessionIds(rest)) results.set(root, row);
  return results;
}

/**
 * The transcript of an indexed session that no conversation owns, or null. Search
 * indexes every transcript, but only a part belongs to dashboard conversations; a
 * hit on one of the rest arrives as a session id and is served read-only.
 *
 * `name` comes from the URL, so it is only ever compared with ids: a Claude id with
 * the file names below `~/.claude/projects/`, any other id with those of the index.
 * `agent-*` names (work agents, Claude subagents) are never looked up (PAN-3950 W3).
 */
export async function resolveUnregisteredSessionFile(name: string): Promise<string | null> {
  if (name.startsWith('agent-')) return null;
  const claudeFile = isClaudeSessionId(name) ? await findClaudeSessionFileById(name) : null;
  return claudeFile ?? indexedTranscript(name);
}

/** The transcript of an indexed session of any harness but Claude Code, or null. */
export async function indexedTranscript(sessionId: string): Promise<string | null> {
  const { enabled, dbPath, model } = getConversationSearchConfig();
  // The job would create a missing database.
  if (!enabled || !await access(dbPath).then(() => true, () => false)) return null;
  const result = await runDashboardDbJob<ChunkSearchJobResult<LiveConversationSession[]>>(
    'filterLiveConversationSessions',
    { dbPath, model, sessionIds: [sessionId] },
  );
  const filePath = result.available ? result.value[0]?.filePath : undefined;
  return filePath && transcriptKindOfPath(filePath) !== 'claude-jsonl' ? filePath : null;
}
