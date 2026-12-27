/**
 * PAN-7574: what `issues` and `issue_comment` events said about the tickets of a repository.
 *
 * An event carries the whole ticket, so whoever shows tickets takes it over at once. But it confirms nothing: when the
 * event about one ticket got lost and one about another came after it, the newest change looks complete. So a list keeps
 * the time of its last read, and what changed since then is read `ISSUE_CHECK_MS` after the first change that no read
 * confirmed. A lost event shows then, and steady events cannot push that read away.
 *
 * In memory only. What came before this process listened, or while there was no network, is not known: then nothing is
 * explained, and the lists are read at once.
 */
import { createHash } from 'node:crypto';

export interface EventIssue {
  number: number;
  updated_at: string;
  state?: string;
  labels?: Array<string | { name?: string }>;
  [field: string]: unknown;
}

/** How long a list may rest on events alone. Repositories without webhooks have always been read this often. */
export const ISSUE_CHECK_MS = 15 * 60_000;
/** Older events are forgotten, and with them the claim to know everything since. */
const KEPT_MS = 24 * 60 * 60_000;

/** What the lists of the pipeline need of a ticket. Its text would be much to keep. */
export type SaidTicket = Pick<EventIssue, 'number' | 'updated_at' | 'state' | 'labels'>;

interface Said {
  /** In the order they came: the newest version of a ticket is the last one. `content` is a digest. */
  events: Array<{ issue: SaidTicket; content: string; at: number }>;
  /** Since then every event that came is in `events`, and none left a doubt. */
  since: number;
}

let listeningSince = Date.now();
const repositories = new Map<string, Said>();
const keyOf = (repository: string): string => repository.toLowerCase();
const namesOf = (labels: EventIssue['labels']): string[] => (labels ?? []).flatMap((label) => (typeof label === 'string' ? label : label.name ?? []));
/** What the row of a ticket is made of. Counters such as the reactions may differ in two events of the same second. */
const contentOf = ({ state, labels, title, body, assignees }: EventIssue): string => createHash('sha256')
  .update(JSON.stringify([state, namesOf(labels).sort(), title, body, assignees])).digest('base64');

/** `gone`: the ticket was deleted, or moved to another repository. */
export function noteIssueEvent(repository: string, issue: EventIssue, gone: boolean, now: number = Date.now()): void {
  const key = keyOf(repository);
  const said = repositories.get(key) ?? { events: [], since: listeningSince };
  repositories.set(key, said);
  if (said.events[0] && now - said.events[0].at >= KEPT_MS) {
    said.events = said.events.filter(({ at }) => now - at < KEPT_MS);
    said.since = Math.max(said.since, now - KEPT_MS);
  }
  const last = said.events.findLast((event) => event.issue.number === issue.number);
  const content = contentOf(issue);
  const isUnclear = gone || !Number.isFinite(Date.parse(issue.updated_at))
    // GitHub counts whole seconds and does not order its deliveries: nobody knows which of the two is the newer one.
    || (issue.updated_at === last?.issue.updated_at && content !== last.content);
  if (isUnclear) Object.assign(said, { events: [], since: now + 1 });
  // Else it came late, or twice.
  else if (!last || issue.updated_at > last.issue.updated_at) {
    const { number, updated_at, state } = issue;
    said.events.push({ issue: { number, updated_at, ...(state === undefined ? {} : { state }), labels: namesOf(issue.labels) }, content, at: now });
  }
}

/** There was no network, so events may be missing. */
export function doubtIssueEvents(now: number = Date.now()): void {
  listeningSince = now + 1;
  repositories.clear();
}

/**
 * The tickets that events brought since a list was read, when these events explain `mark`, the newest change of the
 * repository. Null: read the list. Something else changed, or events may be missing, or it is time for the check.
 */
export function issuesSaidSince(repository: string, mark: string, readAt: number, now: number = Date.now()): SaidTicket[] | null {
  const events = explaining(repository, mark, readAt);
  if (!events || now - events[0]!.at >= ISSUE_CHECK_MS) return null;
  return [...new Map(events.map(({ issue }) => [issue.number, issue])).values()];
}

/** When a list that was read at `readAt` is to be read again, while events explain `mark` (ms). Null: they do not. */
export function issueCheckDueAt(repository: string, mark: string, readAt: number): number | null {
  const first = explaining(repository, mark, readAt)?.[0];
  return first ? first.at + ISSUE_CHECK_MS : null;
}

function explaining(repository: string, mark: string, readAt: number): Said['events'] | null {
  const said = repositories.get(keyOf(repository));
  if (!said || readAt < said.since) return null;
  const events = said.events.filter(({ at }) => at >= readAt);
  return events.some(({ issue }) => issue.updated_at === mark) ? events : null;
}

export function resetIssueEventsForTests(now: number = Date.now()): void {
  repositories.clear();
  listeningSince = now;
}
