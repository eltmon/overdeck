/**
 * Who, with which model and harness, and for which issue, made each commit of
 * a dashboard codebase timelapse (PAN-6669 WI-5, PRD D8). The result is the
 * timelapse data's `attributes` map: one value per key per commit, always
 * ending in a fallback, never an empty string.
 *
 * - `agent`: the commit's attribution — `conversation:<name>`, the agent id,
 *   or `Unattributed`.
 * - `model` / `harness`: the agent's session that was still active at the
 *   commit time (session index), else the conversation row, else a
 *   `Co-Authored-By: <Name> <noreply@anthropic.com>` line (harness
 *   `claude-code`), else `Unknown`.
 * - `issue`: the squash subject's issue id, else the issue in the agent id,
 *   else the conversation row's issue, else `No issue`.
 * - Hidden click-through keys, never offered as a color-by choice:
 *   `sessionId` (agents) and `conversation` (conversations).
 *
 * Session indexes are read once per distinct agent id per call, at most four
 * at a time (the threadpool hazard of many concurrent file reads).
 */
import { join } from 'node:path';

import type { Attributes } from '@overdeck/timelapse';

import { createPromiseConcurrencyLimiter } from '../concurrency.js';
import { getConversationByTmuxSession } from '../overdeck/conversations.js';
import { getOverdeckHome } from '../paths.js';
import { readSessionIndexFile, type SessionIndexEntry } from '../session-history.js';
import type { CommitMeta } from './commit-meta.js';
import { rallyIdInAgentName } from '../issue-id-pattern.js';

export const ATTRIBUTE_KEYS = ['agent', 'model', 'harness', 'issue'] as const;

const UNATTRIBUTED = 'Unattributed';
const UNKNOWN = 'Unknown';
const NO_ISSUE = 'No issue';

export interface ConversationAttribution {
  name: string;
  model: string | null;
  harness: string | null;
  issueId: string | null;
}

export interface AttributionDeps {
  sessionsFor(agentId: string): Promise<SessionIndexEntry[]>;
  conversation(nameOrSession: string): ConversationAttribution | null;
}

const AGENT_ISSUE = /[a-z][a-z0-9]*-\d+/i;
const ANTHROPIC_CO_AUTHOR = /^\s*Co-Authored-By:\s*(.+?)\s*<noreply@anthropic\.com>\s*$/im;

const defaultDeps: AttributionDeps = {
  async sessionsFor(agentId) {
    return (await readSessionIndexFile(join(getOverdeckHome(), 'agents', agentId, 'sessions.json'))).entries;
  },
  conversation(nameOrSession) {
    try {
      const row = getConversationByTmuxSession(nameOrSession);
      return row ? { name: row.name, model: row.model, harness: row.harness, issueId: row.issueId } : null;
    } catch {
      return null;
    }
  },
};

function present(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function epochSeconds(iso: string): number {
  return Date.parse(iso) / 1000;
}

/** The session still active at `t`: the first with `at >= t`, else the latest. */
function sessionAt(entries: readonly SessionIndexEntry[], t: number): SessionIndexEntry | null {
  const dated = entries.filter((entry) => Number.isFinite(epochSeconds(entry.at)));
  if (dated.length === 0) return null;
  dated.sort((a, b) => epochSeconds(a.at) - epochSeconds(b.at));
  return dated.find((entry) => epochSeconds(entry.at) >= t) ?? dated[dated.length - 1];
}

export async function attributeCommits(commits: Iterable<CommitMeta>, deps: Partial<AttributionDeps> = {}): Promise<Attributes> {
  const sessionsFor = deps.sessionsFor ?? defaultDeps.sessionsFor;
  const conversationOf = deps.conversation ?? defaultDeps.conversation;
  const list = [...commits];

  const limit = createPromiseConcurrencyLimiter(4);
  const agentIds = new Set<string>();
  for (const commit of list) if (commit.attribution?.source === 'agent') agentIds.add(commit.attribution.value);
  const sessions = new Map<string, SessionIndexEntry[]>();
  await Promise.all(
    [...agentIds].map((agentId) =>
      limit(async () => {
        try {
          sessions.set(agentId, await sessionsFor(agentId));
        } catch {
          sessions.set(agentId, []);
        }
      }),
    ),
  );

  const conversations = new Map<string, ConversationAttribution | null>();
  const conversationFor = (value: string): ConversationAttribution | null => {
    if (!conversations.has(value)) conversations.set(value, conversationOf(value));
    return conversations.get(value) ?? null;
  };

  const attributes: Attributes = {};
  for (const commit of list) {
    const values: Record<string, string> = {};
    const attribution = commit.attribution;
    let session: SessionIndexEntry | null = null;
    let conversation: ConversationAttribution | null = null;
    if (attribution?.source === 'agent') {
      values.agent = attribution.value;
      session = sessionAt(sessions.get(attribution.value) ?? [], commit.t);
      const sessionId = present(session?.sessionId);
      if (sessionId) values.sessionId = sessionId;
    } else if (attribution?.source === 'conversation') {
      conversation = conversationFor(attribution.value);
      const name = present(conversation?.name) ?? attribution.value.replace(/^conv-/, '');
      values.agent = `conversation:${name}`;
      values.conversation = name;
    } else {
      values.agent = UNATTRIBUTED;
    }

    const coAuthor = present(ANTHROPIC_CO_AUTHOR.exec(commit.body)?.[1]);
    values.model = present(session?.model) ?? present(conversation?.model) ?? coAuthor ?? UNKNOWN;
    values.harness = present(session?.harness) ?? present(conversation?.harness) ?? (coAuthor ? 'claude-code' : null) ?? UNKNOWN;

    const agentIssue = attribution?.source === 'agent'
      ? rallyIdInAgentName(attribution.value) ?? AGENT_ISSUE.exec(attribution.value)?.[0]?.toUpperCase()
      : undefined;
    values.issue = present(commit.subjectIssue) ?? present(agentIssue) ?? present(conversation?.issueId) ?? NO_ISSUE;

    attributes[commit.sha] = values;
  }
  return attributes;
}
