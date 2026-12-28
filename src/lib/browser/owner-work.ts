/**
 * PAN-7711 D-1: whether the work of a browser tab's owner is finished.
 *
 * `finished`: an archived conversation, or an issue that its tracker has closed. `open`: any other
 * conversation or issue, and a floating pane. `unknown`: an issue whose state is not known, a
 * conversation without a row, a linked conversation, and every failed read.
 *
 * The answer is derived at each call and never stored, so an unarchive or a reopen wins at once.
 *
 * `issue-state-index.ts` says to ask the tracker before something is closed. That rule is for work
 * that cannot be undone. A closed tab can be reopened from History, and the sweep waits 24 hours,
 * so this module uses the state that the dashboard holds.
 */
import { parseLinkedConversationName, type BrowserTabOwner } from '@overdeck/contracts';

import type { HeldIssue, IssueStates, IssueStatesOptions } from '../cloister/issue-state-index.js';

/** An issue whose state is unknown causes at most one background tracker read in this time (NFR-2). */
export const UNKNOWN_ISSUE_ASK_MS = 60 * 60_000;

export interface OwnerWork {
  readonly work: 'finished' | 'open' | 'unknown';
  /** When the work finished, in epoch ms; null when it is not finished or the time is not known. */
  readonly finishedAt: number | null;
  readonly title: string | null;
}

/** The work of each owner, by {@link ownerKey}. Never rejects. */
export type OwnerWorkResolver = (owners: readonly BrowserTabOwner[]) => Promise<ReadonlyMap<string, OwnerWork>>;

export interface OwnerWorkDeps {
  readonly conversation: (name: string) => Promise<{ readonly title: string | null; readonly archivedAt: string | null } | null>;
  /** The title of a linked conversation `@<machine>/<name>` from its cached row. */
  readonly linkedTitle: (name: string) => Promise<string | null>;
  readonly issueStates: (issueIds: readonly string[], options: IssueStatesOptions) => Promise<IssueStates | null>;
  readonly heldIssue: (issueId: string) => Promise<HeldIssue | null>;
  readonly now: () => number;
}

export const UNKNOWN_OWNER_WORK: OwnerWork = { work: 'unknown', finishedAt: null, title: null };

export function ownerKey(owner: BrowserTabOwner): string {
  if (owner.kind === 'floating') return `floating:${owner.group ?? ''}`;
  return owner.kind === 'issue' ? `issue:${owner.issueId.toUpperCase()}` : `conversation:${owner.name}`;
}

const defaultDeps = (): OwnerWorkDeps => ({
  conversation: async (name) => (await import('../overdeck/conversations.js')).getConversationByName(name),
  linkedTitle: async (name) => {
    const linked = parseLinkedConversationName(name);
    if (!linked) return null;
    const { getLinkedConversation } = await import('../overdeck/linked-conversations.js');
    return getLinkedConversation(linked.target, linked.name)?.row.title ?? null;
  },
  issueStates: async (ids, options) => (await import('../cloister/issue-state-index.js')).readIssueStates(ids, options),
  heldIssue: async (id) => (await import('../cloister/issue-state-index.js')).readHeldIssue(id),
  now: Date.now,
});

const timeOf = (text: string | null): number | null => {
  const time = text === null ? Number.NaN : Date.parse(text);
  return Number.isNaN(time) ? null : time;
};

export function createOwnerWork(deps: OwnerWorkDeps = defaultDeps()): OwnerWorkResolver {
  /** When each unknown issue was last handed to the background tracker read. */
  const askedAt = new Map<string, number>();

  const conversationWork = async (name: string): Promise<OwnerWork> => {
    // The cached row also goes away on an unlink, so neither a row nor a missing one proves anything.
    if (parseLinkedConversationName(name)) return { ...UNKNOWN_OWNER_WORK, title: await deps.linkedTitle(name) };
    const row = await deps.conversation(name);
    if (!row) return UNKNOWN_OWNER_WORK;
    return row.archivedAt === null
      ? { work: 'open', finishedAt: null, title: row.title }
      : { work: 'finished', finishedAt: timeOf(row.archivedAt), title: row.title };
  };

  /** The held states. An issue that is still unknown is also asked for in the background, for the next call. */
  const issueStates = async (ids: readonly string[]): Promise<IssueStates> => {
    const held = (await deps.issueStates(ids, { heldOnly: true })) ?? new Map<string, never>();
    const now = deps.now();
    for (const [id, at] of askedAt) if (now - at >= UNKNOWN_ISSUE_ASK_MS) askedAt.delete(id);
    const ask = ids.filter((id) => (held.get(id) ?? 'unknown') === 'unknown' && !askedAt.has(id));
    if (ask.length === 0) return held;
    for (const id of ask) askedAt.set(id, now);
    return new Map([...held, ...((await deps.issueStates(ask, {})) ?? [])]);
  };

  const issueWork = async (id: string, states: IssueStates): Promise<OwnerWork> => {
    const state = states.get(id) ?? 'unknown';
    const issue = await deps.heldIssue(id);
    const title = issue?.title ?? null;
    if (state !== 'closed') return { work: state, finishedAt: null, title };
    return { work: 'finished', finishedAt: timeOf(issue?.closedAt ?? null), title };
  };

  return async (owners) => {
    const byKey = new Map(owners.map((owner) => [ownerKey(owner), owner]));
    const ids = [...byKey.values()].flatMap((owner) => (owner.kind === 'issue' ? [owner.issueId.toUpperCase()] : []));
    const states = ids.length === 0 ? new Map<string, never>() : await issueStates(ids).catch(() => new Map<string, never>());
    const answers = [...byKey].map(async ([key, owner]): Promise<readonly [string, OwnerWork]> => {
      if (owner.kind === 'floating') return [key, { work: 'open', finishedAt: null, title: null }];
      const work = owner.kind === 'issue' ? issueWork(owner.issueId.toUpperCase(), states) : conversationWork(owner.name);
      return [key, await work.catch(() => UNKNOWN_OWNER_WORK)];
    });
    return new Map(await Promise.all(answers));
  };
}
