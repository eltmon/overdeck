/**
 * Which conversation wrote an issue's change, and whether a session has had a turn since a
 * given time (PAN-7274).
 *
 * A conversation that works on several issues is linked to one of them at most, and its cost
 * rows can miss the others, so the commits are asked first: the git shim signs each one with
 * `Overdeck-Conversation: <session>`. The issue's own conversations are the fallback.
 *
 * A turn is a prompt that reached the session. Claude Code reports each one as
 * `agent.message_received`; for the other harnesses the supervisor's `turn-started` is stored
 * as a bare `agent.activity_changed` (`working`, no hook name). A turn that was already
 * running at the given time is not a turn since then.
 */
import { isFlywheelConversationName } from '../flywheel/constants.js';
import { newestTrailerValue } from '../git/attributed-commits.js';
import { getConversationByTmuxSession, listIssueConversations } from './conversations.js';
import { getOverdeckDatabase } from './infra.js';

export interface AuthorConversation {
  /** The conversation's name, as `/conv/<name>` takes it. */
  readonly name: string;
  /** Its session, as `pan tell` and the stored events name it. */
  readonly session: string;
}

export async function findAuthorConversation(input: {
  issueId: string;
  workspacePath: string;
  /** The branch the change goes into, as a git ref (`origin/main`). */
  base: string;
}): Promise<AuthorConversation | null> {
  const signed = await newestTrailerValue({
    repoPath: input.workspacePath,
    key: 'Overdeck-Conversation',
    base: input.base,
    skip: isFlywheelConversationName,
  }).catch(() => null); // A polyrepo wrapper has no such branch; its linked conversations still answer.
  const author = signed ? getConversationByTmuxSession(signed) : null;
  if (author && !author.archivedAt) return { name: author.name, session: author.tmuxSession };
  const linked = listIssueConversations(input.issueId).filter((conversation) => !isFlywheelConversationName(conversation.tmuxSession));
  const newest = linked.find((conversation) => conversation.status === 'active') ?? linked[0];
  return newest ? { name: newest.name, session: newest.tmuxSession } : null;
}

/** The session of a conversation that was started on the issue after `sinceMs`, or null. */
export function conversationStartedSince(issueId: string, sinceMs: number): string | null {
  return listIssueConversations(issueId).find((conversation) =>
    !isFlywheelConversationName(conversation.tmuxSession) && Date.parse(conversation.createdAt) > sinceMs)?.tmuxSession ?? null;
}

/** Whether a prompt reached the session after `sinceMs`. */
export function sessionHadTurnSince(session: string, sinceMs: number): boolean {
  const row = getOverdeckDatabase()
    .prepare(`
      SELECT 1 AS found FROM events
      WHERE type = 'agent.message_received' AND timestamp > ?
        AND json_extract(payload, '$.agentId') = ?
        AND json_extract(payload, '$.direction') = 'to_agent'
      UNION ALL
      SELECT 1 AS found FROM events
      WHERE type = 'agent.activity_changed' AND timestamp > ?
        AND json_extract(payload, '$.agentId') = ?
        AND json_extract(payload, '$.activity') = 'working'
        AND json_extract(payload, '$.hookName') IS NULL
        AND json_extract(payload, '$.currentTool') IS NULL
      LIMIT 1
    `)
    .get(sinceMs, session, sinceMs, session);
  return row != null;
}
