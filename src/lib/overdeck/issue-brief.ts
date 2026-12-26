/**
 * What the agent worked from when an issue has no plan (PAN-7198): the brief
 * of the conversation that took the issue on, `<worktree>/.pan/handoff-brief.md`,
 * or else that conversation's handoff document.
 *
 * A brief is an untracked file in the conversation's folder. It goes away with
 * the worktree, and the same path can hold the brief of another task, so a brief
 * counts only when it names the issue. A file that is missing or cannot be read
 * is skipped, never an error.
 */
import { open, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';

import { firstIssueIdInTitle } from '../lifecycle/handoff-successors.js';
import { getOverdeckDatabase } from './infra.js';

/** The longest brief that is returned whole. */
export const ISSUE_BRIEF_MAX_BYTES = 256 * 1024;

export interface IssueBrief {
  text: string;
  /** The file is longer than `ISSUE_BRIEF_MAX_BYTES`; `text` is its start. */
  truncated: boolean;
  source: 'brief-file' | 'handoff-doc';
  conversation: { name: string; title: string | null };
}

interface BriefCandidate {
  name: string;
  title: string | null;
  issueId: string | null;
  cwd: string | null;
  handoffDocPath: string | null;
}

/**
 * The issue's operator-side conversations, newest first. The filter of
 * `listIssueConversations` (`conversations.ts`) without its archive rule, and
 * with the title deciding when no issue is recorded: a finished handoff is archived.
 */
function listBriefCandidates(issueId: string): BriefCandidate[] {
  const rows = getOverdeckDatabase().prepare(`
    SELECT c.name AS name, c.title AS title, c.issue_id AS issueId, c.cwd AS cwd, c.handoff_doc_path AS handoffDocPath
    FROM conversations c
    WHERE (UPPER(c.issue_id) = ? OR (c.issue_id IS NULL AND UPPER(c.title) LIKE ?))
      AND c.name NOT LIKE 'agent-%'
      AND c.name NOT LIKE 'planning-%'
      AND c.name NOT LIKE 'specialist-%'
      AND c.lane_role IS NULL
      AND c.origin <> 'vault'
    ORDER BY c.created_at DESC
  `).all(issueId, `%${issueId}%`) as BriefCandidate[];
  return rows.filter((row) => row.issueId !== null || firstIssueIdInTitle(row.title) === issueId);
}

async function readStart(path: string): Promise<{ text: string; truncated: boolean } | null> {
  if (!(await stat(path)).isFile()) return null;
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(ISSUE_BRIEF_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const truncated = length > ISSUE_BRIEF_MAX_BYTES;
    // `stream` leaves out a character that the cut splits.
    const text = new TextDecoder().decode(buffer.subarray(0, Math.min(length, ISSUE_BRIEF_MAX_BYTES)), { stream: truncated });
    return { text, truncated };
  } finally {
    await file.close();
  }
}

/** The brief in the conversation's folder, when it is a file of that folder and names the issue. */
async function readBriefFile(cwd: string, issueId: string): Promise<{ text: string; truncated: boolean } | null> {
  try {
    const [folder, path] = await Promise.all([realpath(cwd), realpath(join(cwd, '.pan', 'handoff-brief.md'))]);
    if (!path.startsWith(folder.endsWith(sep) ? folder : folder + sep)) return null;
    const brief = await readStart(path);
    return brief && new RegExp(`\\b${issueId}\\b`, 'i').test(brief.text) ? brief : null;
  } catch {
    return null;
  }
}

/** What the issue's agent worked from, or null. `issueId` is a valid issue ID (`parseIssueId`). */
export async function readIssueBrief(issueId: string): Promise<IssueBrief | null> {
  const issue = issueId.toUpperCase();
  const candidates = listBriefCandidates(issue);
  const conversationOf = ({ name, title }: BriefCandidate) => ({ name, title });
  for (const candidate of candidates) {
    const brief = candidate.cwd ? await readBriefFile(candidate.cwd, issue) : null;
    if (brief) return { ...brief, source: 'brief-file', conversation: conversationOf(candidate) };
  }
  for (const candidate of candidates) {
    const doc = candidate.handoffDocPath ? await readStart(candidate.handoffDocPath).catch(() => null) : null;
    if (doc) return { ...doc, source: 'handoff-doc', conversation: conversationOf(candidate) };
  }
  return null;
}
