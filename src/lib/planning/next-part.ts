/**
 * A ticket in several parts (PAN-8466): one part is merged, and the next one is planned and built.
 *
 * The journal entry `part.next-requested` is the only record of it. Without the entry every function
 * here answers nothing, so a ticket with one part behaves as before.
 *
 * Imports only the journal and the project registry, so that the derived issue state can read it
 * without an import cycle.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { readPipelineJournal, type PipelineJournalEntry } from '../cloister/pipeline-journal.js';
import { getIssueWorkspacePath } from '../overdeck/issue-projects.js';

/** The `data` of a `part.next-requested` entry. */
export interface NextPart {
  /** The part that is planned and built now. */
  part: number;
  /** The part that `mergedPr` merged. */
  mergedPart: number;
  mergedPr: number;
  mergedPrUrl: string;
  /** IDs of the plan items that were completed or cancelled with the merged part. */
  closedItems: string[];
  /** The work agent's proposal for the next part, relative to the workspace. */
  notes?: string;
}

/** Where a work agent prepares its proposal for the next part, relative to the workspace. */
export const NEXT_PART_NOTES = '.overdeck/next-part.md';

/** Where the door keeps the proposal for part `part`, relative to the workspace. */
export function partNotesPath(part: number): string {
  return `.overdeck/part-${part}-notes.md`;
}

/** What an item ID and a pull request address look like. Both end up in the planner's prompt. */
const ITEM_ID = /^[\w.:-]{1,200}$/;
const PR_URL = /^https:\/\/[^\s<>()[\]]+$/;

const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0;

/** The entry's data, or null when it is no usable request. The agent can write this file. */
function parseNextPart(entry: PipelineJournalEntry): NextPart | null {
  if (entry.type !== 'part.next-requested') return null;
  const { part, mergedPart, mergedPr, mergedPrUrl, closedItems, notes } = entry.data ?? {};
  if (!isCount(part) || !isCount(mergedPr)) return null;
  return {
    part,
    mergedPart: isCount(mergedPart) ? mergedPart : Math.max(part - 1, 1),
    mergedPr,
    mergedPrUrl: typeof mergedPrUrl === 'string' && PR_URL.test(mergedPrUrl) ? mergedPrUrl : '',
    closedItems: Array.isArray(closedItems) ? closedItems.filter((id): id is string => typeof id === 'string' && ITEM_ID.test(id)) : [],
    // Only the door's own file name: the planner is told to read it.
    ...(notes === partNotesPath(part) ? { notes } : {}),
  };
}

/** Every requested part, oldest first: one for each merged pull request, and its last entry wins. */
export function readRequestedParts(workspacePath: string): NextPart[] {
  const byPr = new Map<number, NextPart>();
  for (const entry of readPipelineJournal(workspacePath)) {
    const part = parseNextPart(entry);
    if (part) byPr.set(part.mergedPr, part);
  }
  return [...byPr.values()];
}

/** The part that the ticket goes on with, or null when none was requested or a later merge ended it. */
export function readNextPart(workspacePath: string): NextPart | null {
  const entries = readPipelineJournal(workspacePath);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.type === 'merge.completed') return null;
    const part = parseNextPart(entry);
    if (part) return part;
  }
  return null;
}

/** `readNextPart` for the issue's own workspace. Never throws. */
export function nextPartOfIssue(issueId: string): NextPart | null {
  try {
    const workspacePath = getIssueWorkspacePath(issueId);
    return workspacePath ? readNextPart(workspacePath) : null;
  } catch {
    return null;
  }
}

/**
 * The merge of pull request `mergedPr` left the issue open for its next part, so what that part runs
 * on must stay. A number that nobody knows counts as the recorded one. Another number is the merge of
 * the next part itself, also when its `merge.completed` was never stored.
 */
export function goesOnAfterPr(issueId: string, mergedPr: number | null | undefined): boolean {
  const next = nextPartOfIssue(issueId);
  return next !== null && (mergedPr ?? next.mergedPr) === next.mergedPr;
}

/** What the planner of a next part is told about the merged ones; empty for every other ticket. */
export function nextPartPromptSection(workspacePath: string): string {
  const next = readNextPart(workspacePath);
  if (!next) return '';
  const reference = ({ mergedPr, mergedPrUrl }: NextPart): string => (mergedPrUrl ? `[#${mergedPr}](${mergedPrUrl})` : `#${mergedPr}`);
  const parts = readRequestedParts(workspacePath).map((part) =>
    `- Part ${part.mergedPart}: pull request ${reference(part)}. Closed items: ${part.closedItems.map((id) => `\`${id}\``).join(', ') || 'none recorded'}`);
  // Only the name of the file: an agent wrote it, so its text never enters the prompt.
  const notes = partNotesPath(next.part);
  return `
## This ticket goes on: part ${next.part}

These parts are merged:
${parts.join('\n')}

- The closed items are done. Do not plan them again and do not use their IDs: \`pan plan finalize\` refuses a reused ID. Plan only what the ticket still asks for.
- Exclude an expected behavior of a merged part with the reason "merged with #${next.mergedPr}", naming the pull request of its part. Finalize imports the behaviors of the old critique files again, because they stay in \`.pan/drafts/\`; each needs this answer once.
- Keep a section \`## Merged parts\` in the PRD, one line for each part with its pull request, so that the critic and the review see it.
- The PRD exists already. Change it to describe this part: begin each requirement of a merged part with \`Retired\`, and go on with the numbering.
${existsSync(join(workspacePath, notes)) ? `- Read \`${notes}\` first. It is the proposal of the work agent that built the last part; check it against the ticket and the code.\n` : ''}`;
}
