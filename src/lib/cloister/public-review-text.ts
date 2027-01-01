/**
 * What a review says on the pull request of a private ticket (PAN-8090).
 *
 * The pull request is in the code repository, where people read it who may not read the ticket. A review report quotes
 * the ticket and the criteria of its plan, so the pull request gets the verdict and the headings of the findings, and
 * the report stays in the workspace. In doubt a finding keeps its file and loses its wording.
 *
 * Nothing here throws, because a verdict never waits for its text.
 */
import { readFile } from 'node:fs/promises';

import { homeWorkspacePath } from '../issue-home-record.js';
import { splitProjectOf } from '../projects/issues-repo.js';
import { findTicketText, readTicketFacts, type TicketFacts } from '../projects/ticket-text.js';
import { parseBlockingFinding } from '../review-findings.js';
import { hasLocalPlan, localPlanSpecPath } from '../xbrief/local-plan-store.js';

export const NOTES_IN_WORKSPACE = 'The notes are in the workspace.';

export interface ReviewText {
  /** The first line, with the verdict. Overdeck's own words, which are not compared. */
  heading: string;
  notes?: string;
  /** The headings of the findings. */
  blockers?: readonly string[];
}

const wordsOf = (text: string): string[] => text.normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The titles of the items and criteria of the plan. */
async function planCriteria(issueId: string): Promise<string[]> {
  if (!hasLocalPlan(issueId)) return [];
  interface Item { title?: unknown; items?: Item[] }
  const { plan } = JSON.parse(await readFile(localPlanSpecPath(issueId), 'utf-8')) as { plan?: { items?: Item[] } };
  const titles = (items: Item[] = []): string[] => items.flatMap(({ title, items: inner }) => [...(typeof title === 'string' ? [title] : []), ...titles(inner)]);
  // A shorter one is what any finding can say.
  return titles(plan?.items).map((title) => wordsOf(title)).filter((words) => words.length >= 4).map((words) => words.join(' '));
}

type Check = (text: string) => boolean;

/** Whether a text can be shown outside: null when the ticket is not private, and 'unreadable' when nobody can tell. */
async function publicCheck(issueId: string, workspacePath: string | undefined): Promise<Check | 'unreadable' | null> {
  const split = splitProjectOf(issueId);
  if (!split) return null;
  try {
    const [facts, criteria] = await Promise.all([
      readTicketFacts(issueId, workspacePath ?? homeWorkspacePath(split.project, issueId)) as Promise<TicketFacts>, planCriteria(issueId),
    ]);
    return (text) => findTicketText(text, facts, 'message') === null && !criteria.some((criterion) => ` ${wordsOf(text).join(' ')} `.includes(` ${criterion} `));
  } catch (error) {
    console.warn(`[public-review-text] ${issueId}: the review on the pull request has no wording: ${error instanceof Error ? error.message : String(error)}`);
    return 'unreadable';
  }
}

function publicHeading(heading: string, isPublic: Check): string {
  const { files, title } = parseBlockingFinding(heading);
  // The title alone too: a short title of a ticket counts only when it is the whole text.
  if (isPublic(heading) && (title === '' || isPublic(title))) return heading;
  // `owner/repo` of the tickets looks like a file.
  const file = files.find(isPublic);
  return file ? `Finding in \`${file}\`` : 'Finding';
}

/** Notes as they may stand on the pull request. Those of every other ticket come back unchanged, without a read. */
export async function publicNotes(issueId: string, notes: string | undefined, workspacePath?: string): Promise<string | undefined> {
  if (!notes) return notes;
  const isPublic = await publicCheck(issueId, workspacePath);
  return isPublic === null || (isPublic !== 'unreadable' && isPublic(notes)) ? notes : NOTES_IN_WORKSPACE;
}

/** The comment with a verdict on the pull request of a private ticket, or null for every other ticket, whose review is posted whole. */
export async function publicReviewText(issueId: string, { heading, notes, blockers = [] }: ReviewText, workspacePath?: string): Promise<string | null> {
  const isPublic = await publicCheck(issueId, workspacePath);
  if (isPublic === null) return null;
  const count = blockers.length === 1 ? '1 finding' : `${blockers.length} findings`;
  if (isPublic === 'unreadable') return [heading, ...(blockers.length > 0 ? [`${count}.`] : []), 'The report is in the workspace.'].join('\n\n');
  const said = blockers.length > 0
    ? [`${count}:`, blockers.map((blocker) => `- ${publicHeading(blocker, isPublic)}`).join('\n')]
    : notes ? [isPublic(notes) ? notes : NOTES_IN_WORKSPACE] : [];
  return [heading, ...said, 'The report is in the workspace.'].join('\n\n');
}
