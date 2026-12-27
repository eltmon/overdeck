/**
 * What the agent worked from when an issue has no plan (PAN-7198): the brief
 * of the conversation that took the issue on, `<worktree>/.pan/handoff-brief.md`,
 * or else that conversation's handoff document.
 *
 * PAN-7324: a conversation that wrote the issue's commits is often linked to
 * another issue. Its brief or document counts when it names this one, and else
 * the first message to it that does: that message gave the job.
 *
 * A brief is an untracked file in the conversation's folder. It goes away with
 * the worktree, and the same path can hold the brief of another task, so a brief
 * counts only when it names the issue. A file that is missing or cannot be read
 * is skipped, never an error.
 */
import { createReadStream } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';

import { isUserTextEntry } from '../ask-user-question-signals.js';
import { firstIssueIdInTitle } from '../lifecycle/handoff-successors.js';
import { stripPastedContentWrappers } from '../pasted-content.js';
import { isAgentConversationName, type LegacyConversation } from './conversations.js';
import { getOverdeckDatabase } from './infra.js';
import { listConversationsOnIssue, type IssueConversation } from './issue-conversations.js';

/** The longest brief that is returned whole. */
export const ISSUE_BRIEF_MAX_BYTES = 256 * 1024;

export interface IssueBrief {
  text: string;
  /** The file is longer than `ISSUE_BRIEF_MAX_BYTES`; `text` is its start. */
  truncated: boolean;
  source: 'brief-file' | 'handoff-doc' | 'message';
  conversation: { name: string; title: string | null };
  /** When the message was sent, for the source `message`. */
  at?: string;
}

export interface IssueBriefDependencies {
  resolveSessionFile(conversation: LegacyConversation): Promise<string | null>;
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

const namesIssue = (issueId: string) => new RegExp(`(?<![A-Z0-9-])${issueId}(?![0-9])`, 'i');

/** `isUserTextEntry` says that a person or another conversation sent it. */
function messageText(entry: { message?: { content?: unknown } }): string {
  const content = entry.message?.content;
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.flatMap((block: { type?: unknown; text?: unknown }) => (block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).join('\n')
      : '';
  return stripPastedContentWrappers(text).trim();
}

type FoundMessage = { text: string; truncated: boolean; at?: string };

/**
 * For each transcript and issue: the message, or the byte up to which none was found (PAN-7489). A transcript only
 * grows, so its first message about an issue stays the first one, and a part without one stays without one.
 */
const readSoFar = new Map<string, FoundMessage | number>();
const READ_SO_FAR_MAX = 256;

function remember(key: string, value: FoundMessage | number): void {
  readSoFar.delete(key);
  readSoFar.set(key, value);
  if (readSoFar.size > READ_SO_FAR_MAX) readSoFar.delete(readSoFar.keys().next().value!);
}

/**
 * The first message in a Claude Code transcript that names the issue. The file
 * is read as a stream, only up to that message, and the next time only from where this read ended. Another harness writes other
 * records, so its transcript gives none.
 */
async function firstMessageAbout(path: string, issueId: string): Promise<FoundMessage | null> {
  const key = `${path}\0${issueId}`;
  const known = readSoFar.get(key);
  if (typeof known === 'object') return known;
  const named = namesIssue(issueId);
  const read = (line: string): FoundMessage | null => {
    if (!line.includes('"user"') || !named.test(line)) return null;
    let entry: { isSidechain?: unknown; timestamp?: unknown; message?: { content?: unknown } };
    try { entry = JSON.parse(line); } catch { return null; }
    if (entry.isSidechain === true || !isUserTextEntry(entry)) return null;
    const text = messageText(entry);
    if (!named.test(text)) return null;
    return {
      text: text.slice(0, ISSUE_BRIEF_MAX_BYTES),
      truncated: text.length > ISSUE_BRIEF_MAX_BYTES,
      ...(typeof entry.timestamp === 'string' ? { at: entry.timestamp } : {}),
    };
  };
  try {
    const { size } = await stat(path);
    // A shorter file is another one.
    let start = known !== undefined && known <= size ? known : 0;
    let rest: Buffer[] = [];
    // Leaving the loop closes the file.
    for await (const chunk of createReadStream(path, { start }) as AsyncIterable<Buffer>) {
      const end = chunk.lastIndexOf(0x0a);
      if (end === -1) {
        rest.push(chunk);
        continue;
      }
      const lines = Buffer.concat([...rest, chunk.subarray(0, end)]);
      rest = [chunk.subarray(end + 1)];
      for (const line of lines.toString('utf8').split('\n')) {
        const found = read(line);
        if (!found) continue;
        remember(key, found);
        return found;
      }
      start += lines.length + 1;
    }
    remember(key, start);
    // The last line may still be growing, so it is read again the next time.
    return read(Buffer.concat(rest).toString('utf8'));
  } catch {
    return null;
  }
}

/** The conversations, not agents, that wrote the issue's commits. Oldest first: the first one got the job. */
async function listAuthors(issueId: string): Promise<IssueConversation[]> {
  const worked = await listConversationsOnIssue(issueId, async () => false).catch(() => []);
  return worked.filter((row) => row.issueWork.reasons.includes('commits') && !isAgentConversationName(row.name)).reverse();
}

/** What the issue's agent worked from, or null. `issueId` is a valid issue ID (`parseIssueId`). */
export async function readIssueBrief(issueId: string, deps: IssueBriefDependencies): Promise<IssueBrief | null> {
  const issue = issueId.toUpperCase();
  const candidates = listBriefCandidates(issue);
  const conversationOf = ({ name, title }: Pick<BriefCandidate, 'name' | 'title'>) => ({ name, title });
  for (const candidate of candidates) {
    const brief = candidate.cwd ? await readBriefFile(candidate.cwd, issue) : null;
    if (brief) return { ...brief, source: 'brief-file', conversation: conversationOf(candidate) };
  }
  for (const candidate of candidates) {
    const doc = candidate.handoffDocPath ? await readStart(candidate.handoffDocPath).catch(() => null) : null;
    if (doc) return { ...doc, source: 'handoff-doc', conversation: conversationOf(candidate) };
  }
  for (const author of await listAuthors(issue)) {
    const conversation = conversationOf(author);
    const brief = author.cwd ? await readBriefFile(author.cwd, issue) : null;
    if (brief) return { ...brief, source: 'brief-file', conversation };
    const doc = author.handoffDocPath ? await readStart(author.handoffDocPath).catch(() => null) : null;
    if (doc && namesIssue(issue).test(doc.text)) return { ...doc, source: 'handoff-doc', conversation };
    const path = await deps.resolveSessionFile(author).catch(() => null);
    const message = path ? await firstMessageAbout(path, issue) : null;
    if (message) return { ...message, source: 'message', conversation };
  }
  return null;
}
