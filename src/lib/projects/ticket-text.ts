/**
 * Whether a text holds something of a private ticket (PAN-8090).
 *
 * The tickets of a split project are in a repository of their own, and the code repository may be public. Commits,
 * pull requests and review comments go there, so they are compared with the ticket first. Compared are whole words, in
 * lower case, with every run of other characters than letters and digits as one space.
 *
 * What it finds is told without the text and without the name of the repository, because the answer can be shown outside.
 */
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { runGh } from '../github-quota/run-gh.js';
import { withGitHubEvent } from '../github-quota/event.js';
import { homeWorkspacePath } from '../issue-home-record.js';
import { resolveGitHubIssue } from '../tracker-utils.js';
import { hasLocalPlan, localPlanSpecPath } from '../xbrief/local-plan-store.js';
import { splitProjectOf, ticketsNameOf } from './issues-repo.js';
import { readTicketsMark } from './tickets-mark.js';

export interface TicketFacts {
  readonly issueId: string;
  /** The number of the ticket, which is another issue in the code repository. */
  readonly number: number | null;
  /** `owner/repo` of the tickets. */
  readonly repository: string | null;
  /** The title of the ticket and the one of its plan: a ticket can be renamed. */
  readonly titles: readonly string[];
  /** The body and the comments from before the workspace. Empty when only the plan could be read. */
  readonly texts: readonly string[];
}

/** `message`: what a person or an agent wrote about the work. `added`: lines and names of files that a commit adds. */
export type TicketTextKind = 'message' | 'added';

/** What the agents of a private ticket read about their own texts. Later comments are not compared, so the rule names them. */
export const PRIVATE_TICKET_RULE = 'write nothing of it into a commit message, a file, or the name of a file: not its title, no sentence of it or of its comments, '
  + 'no link to it, not the name of its repository, no `#<number>`, and no closing keyword (a word that makes the forge close an issue) before a number, a link or its ID. '
  + 'Say in your own words what the code does.';

export class TicketUnreadableError extends Error {
  constructor(issueId: string) {
    super(`The ticket ${issueId.toUpperCase()} could not be read.`);
    this.name = 'TicketUnreadableError';
  }
}

const READ_TIMEOUT_MS = 15_000;
/** One push of several repositories, or one `pan done`, reads the ticket once. */
const FRESH_MS = 60_000;
const recent = new Map<string, { at: number; ticket: Ticket }>();

interface Ticket { title: string; body: string; comments: Array<{ body: string; createdAt: string }> }

async function readTicket(issueId: string): Promise<Ticket> {
  const found = resolveGitHubIssue(issueId);
  if (!found.isGitHub) throw new TicketUnreadableError(issueId);
  const known = recent.get(issueId);
  if (known && Date.now() - known.at < FRESH_MS) return known.ticket;
  const { stdout } = await withGitHubEvent('advisory', issueId, () => runGh(
    ['issue', 'view', String(found.number), '--repo', `${found.owner}/${found.repo}`, '--json', 'title,body,comments'],
    { fallbackCaller: 'cli', timeout: READ_TIMEOUT_MS },
  ));
  const { title, body, comments } = JSON.parse(stdout) as { title: string; body: string | null; comments: Ticket['comments'] };
  const ticket: Ticket = { title, body: body ?? '', comments };
  recent.set(issueId, { at: Date.now(), ticket });
  return ticket;
}

async function planTitle(issueId: string): Promise<string | null> {
  if (!hasLocalPlan(issueId)) return null;
  try {
    const { plan } = JSON.parse(await readFile(localPlanSpecPath(issueId), 'utf-8')) as { plan?: { title?: unknown } };
    return typeof plan?.title === 'string' && plan.title.trim() ? plan.title : null;
  } catch {
    return null;
  }
}

/**
 * What the ticket says, or null without a read when it is not private. Throws `TicketUnreadableError` when neither the
 * ticket nor a plan with a title can be read. `workspacePath` is the workspace or one of its repositories. Later
 * comments are left out: Overdeck writes its reports there, and they quote the commits.
 */
export async function readTicketFacts(issueId: string, workspacePath: string): Promise<TicketFacts | null> {
  const split = splitProjectOf(issueId);
  if (!split) return null;
  const id = issueId.toUpperCase();
  const found = resolveGitHubIssue(id);
  const facts = { issueId: id, number: found.isGitHub ? found.number : null, repository: ticketsNameOf(split.project) };
  const fromPlan = await planTitle(id);
  let ticket: Ticket;
  try {
    ticket = await readTicket(id);
  } catch (error) {
    console.warn(`[ticket-text] ${id} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    if (fromPlan === null) throw new TicketUnreadableError(id);
    return { ...facts, titles: [fromPlan], texts: [] };
  }
  const mark = [workspacePath, dirname(workspacePath), homeWorkspacePath(split.project, id)].map(readTicketsMark).find((one) => one !== null);
  const early = ticket.comments.filter(({ createdAt }) => !mark || Date.parse(createdAt) < Date.parse(mark.createdAt));
  return {
    ...facts,
    titles: [...new Set([ticket.title, ...(fromPlan === null ? [] : [fromPlan])])],
    texts: [ticket.body, ...early.map(({ body }) => body)],
  };
}

const wordsOf = (text: string): string[] => text.normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const holds = (words: readonly string[], part: readonly string[]): boolean => ` ${words.join(' ')} `.includes(` ${part.join(' ')} `);
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A subject without its type (`fix(web):`) and without the ticket's ID. */
function bareSubject(subject: string, issueId: string): string {
  return subject.replace(new RegExp(`(?<![\\w-])${escaped(issueId)}(?![\\w-])`, 'gi'), ' ').replace(/^[^\p{L}\p{N}]*[a-z]+(?:\([^)]*\))?!?:\s/iu, '');
}

const RUN = 8;
function runsOf(words: readonly string[]): string[] {
  return words.slice(RUN - 1).map((_, start) => words.slice(start, start + RUN).join(' '));
}

function holdsTitle(text: string, facts: TicketFacts, kind: TicketTextKind): boolean {
  const words = wordsOf(text);
  const subject = kind === 'message' ? wordsOf(bareSubject(text.trim().split('\n')[0]!, facts.issueId)) : [];
  return facts.titles.flatMap((title) => [wordsOf(title), wordsOf(bareSubject(title, facts.issueId))]).some((title) => {
    if (title.length === 0) return false;
    if (kind === 'added') return title.length >= 5 && holds(words, title);
    return title.length >= 3 ? holds(words, title) : subject.join(' ') === title.join(' ');
  });
}

function holdsWords(text: string, facts: TicketFacts): boolean {
  const known = new Set(facts.texts.flatMap((one) => runsOf(wordsOf(one))));
  return known.size > 0 && runsOf(wordsOf(text)).some((run) => known.has(run));
}

/** GitHub closes issue 12 of the code repository for `fix: #12`. `fix: ABC-12 ...` is only the type of a commit. */
function holdsClosingWord(text: string, issueId: string): boolean {
  const word = '(?<![\\w-])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\\s+\\[?';
  if (new RegExp(`${word}(?:[\\w.-]+/[\\w.-]+)?(?:#|gh-)\\d|${word}https?://`, 'i').test(text)) return true;
  return new RegExp(`${word}${escaped(issueId)}(?![\\w-])`, 'i').test(text.replace(/^\s*[a-z]+(?:\([^)]*\))?!?:/i, ''));
}

function holdsRepository(text: string, repository: string): boolean {
  // Not inside a longer path or name: `src/o/tickets` and `o/tickets-old` are something else.
  return new RegExp(`(?:(?<=\\.com[/:]|\\brepos/)|(?<![\\w./-]))${escaped(repository)}(?=\\.git\\b|(?!\\.?[\\w-]))`, 'i').test(text);
}

/** The first thing of the ticket that the text holds, in words that can be shown outside, or null. */
export function findTicketText(text: string, facts: TicketFacts, kind: TicketTextKind): string | null {
  if (facts.repository !== null && holdsRepository(text, facts.repository)) return 'the name of the repository of the tickets';
  if (holdsTitle(text, facts, kind)) return 'the title of the ticket';
  if (kind === 'added') return null;
  if (holdsClosingWord(text, facts.issueId)) return 'a word that closes an issue, before a number, a link or the ticket';
  if (facts.number !== null && new RegExp(`(?<!\\w)#${facts.number}(?!\\d)`).test(text)) return 'the number of the ticket after a #, which is another issue in the code repository';
  return holdsWords(text, facts) ? `${RUN} words in a row from the ticket` : null;
}
