/**
 * PAN-6087: find a handoff that is already running for the same source, working directory and
 * focus, so a retry does not start a second session in one worktree. A different focus is a
 * different task: one source may fan out several handoffs into one directory.
 *
 * `status` and the archive state are ignored on purpose. Stopping or archiving a conversation does
 * not cancel its fork pipeline, which still starts the session.
 */
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { getStuckForks, type LegacyConversation as Conversation } from './conversations.js';

/** The real path, so a symlink or a trailing slash still names the same directory. */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** The `fork_request` fields the match reads, or null for a missing or invalid request. */
function parseForkRequest(json: string | null | undefined): { forkMode?: unknown; parentConversationName?: unknown; handoffFocus?: unknown } | null {
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The running handoff that matches, or null. Synchronous, so the route can check and then store
 * its own request with no other request in between.
 */
export function findHandoffInProgress(input: { sourceName: string; cwd: string; focus: string | undefined }): Conversation | null {
  return getStuckForks().find((row) => {
    const request = parseForkRequest(row.forkRequest);
    return request?.forkMode === 'handoff'
      && request.parentConversationName === input.sourceName
      && (request.handoffFocus ?? '') === (input.focus ?? '')
      && canonicalPath(row.cwd) === canonicalPath(input.cwd);
  }) ?? null;
}

/** The 409 body that names the running conversation. */
export function handoffInProgressBody(running: Conversation, sourceName: string): { error: string; code: 'handoff-in-progress'; conversation: { id: number; name: string } } {
  return {
    error: `A handoff of ${sourceName} into ${running.cwd} with the same focus is still in progress: conversation ${running.id} (${running.name}). No new conversation was created. Wait for that one; stopping it does not cancel a handoff that is still starting.`,
    code: 'handoff-in-progress',
    conversation: { id: running.id, name: running.name },
  };
}
