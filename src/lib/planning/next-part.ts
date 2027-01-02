/**
 * A ticket in several parts (PAN-8466): one part is merged, and the next one is planned and built.
 *
 * The journal entry `part.next-requested` is the only record of it. Without the entry every function
 * here answers nothing, so a ticket with one part behaves as before.
 *
 * Imports only the journal and the project registry, so that the derived issue state can read it
 * without an import cycle.
 */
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
    mergedPrUrl: typeof mergedPrUrl === 'string' ? mergedPrUrl : '',
    closedItems: Array.isArray(closedItems) ? closedItems.filter((id): id is string => typeof id === 'string') : [],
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
