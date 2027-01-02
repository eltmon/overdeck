/**
 * Who may ask for work in a chat place that is connected to a conversation (PAN-8477). The owner says yes for one person
 * in one tie (`chat-ties.ts`), and the message of that person then tells the conversation so (`chat-tie-text.ts`).
 *
 * - A grant belongs to the id of its tie. Another conversation that takes the place has a new tie, so the yes never
 *   holds for it, also when a cleanup failed.
 * - It is no countdown: it says what a message may ask for, and never whether somebody reads it first.
 * - `mayStart` is asked when a message is delivered, so a change counts for messages that wait.
 * - A list of installed accounts without an account ends its grants, also when it was uninstalled elsewhere (PAN-8525).
 *   Its places are offered no more. A list that could not be read never gets here.
 * - Who can be switched on: a person who wrote in a tied place. A message that went on by itself leaves no card, so
 *   the list names these people too. The owner is never one of them.
 *
 * Only `changePeople` of the gate calls `change`, after it checked the credential. There is no CLI verb and no MCP tool.
 * The log carries ids and outcomes only.
 */
import type { MessageService, ToApproveAsker, ToApproveEntry } from '@overdeck/contracts';

import { resolveTiedConversation } from '../../../lib/overdeck/conversation-successor.js';
import {
  deleteForeignMessageAsker,
  type ForeignMessageAsker,
  type ForeignMessageRecord,
  listForeignMessageAskers,
  listLiveForeignMessages,
  putForeignMessageAsker,
} from '../../../lib/overdeck/foreign-message-records.js';
import { BAD_PEOPLE, type GateResult, NO_ASKER } from './approval-refusals.js';

export interface WorkGrantDeps {
  now(): number;
  newId(): string;
  log(id: string, outcome: string): void;
  /** The account that an entry came through; null while its service is off. */
  account(record: ForeignMessageRecord): string | null;
}

/** What this module reads of a `ChatTie`. Said again here, because `chat-ties.ts` imports the gate. */
interface Tie {
  readonly id: string;
  readonly provider: MessageService;
  readonly installationId: string;
  readonly place: string;
  readonly placeLabel: string;
  readonly conversation: string;
  readonly recent?: readonly { readonly writer: string | null; readonly writerId?: string }[];
}

/** What is connected now, and the messages on their way there. */
export interface TiedPlaces {
  readonly ties: readonly Tie[];
  readonly messages: readonly { readonly tie: Tie; readonly message: { readonly writer: { readonly id: string; readonly name: string; readonly owner: boolean } } }[];
}

/** `ChatTies`, as far as this module asks it. */
export interface TiedPlacesSource {
  all(): Promise<TiedPlaces['ties']>;
  messages(): Promise<TiedPlaces['messages']>;
}

interface Asker {
  readonly tie: Tie;
  readonly personId: string;
  readonly personName: string | null;
  readonly grant: ForeignMessageAsker | null;
}

const NO_PLACES: TiedPlaces = { ties: [], messages: [] };

const keyOf = (tieId: string, personId: string): string => `${tieId}|${personId}`;

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The conversation that a name means now, as `chat-delegation.ts` reads it. */
function conversationNow(name: string): string {
  const tied = resolveTiedConversation(name);
  return tied.kind === 'ok' ? tied.conversation.name : name;
}

export function makeWorkGrants(deps: WorkGrantDeps) {
  let source: TiedPlacesSource | null = null;
  /** The accounts on the last list read; null before the first one. */
  let listed: ReadonlySet<string> | null = null;
  const isListed = (door: string, account: string): boolean => listed === null || listed.has(`${door}|${account}`);

  /** Nothing is connected in a dashboard that runs no connected chats, and while the file cannot be read. */
  async function places(): Promise<TiedPlaces> {
    if (source === null) return NO_PLACES;
    try {
      const connected = ({ provider, installationId }: Tie): boolean => isListed(provider, installationId);
      return { ties: (await source.all()).filter(connected), messages: (await source.messages()).filter(({ tie }) => connected(tie)) };
    } catch {
      deps.log('work', 'places_not_read');
      return NO_PLACES;
    }
  }

  /** The tie whose conversation gets this waiting message. Null for one that goes anywhere else. */
  function tieOf(record: ForeignMessageRecord, { ties }: TiedPlaces): Tie | null {
    const { issueId, conversation, projectKey, bot } = record.target;
    // A thread with work of its own names its project, and its conversation never hears of a grant.
    if (record.kind !== 'message' || record.status !== 'waiting' || conversation === null || issueId !== null || projectKey !== null || bot !== undefined) return null;
    const tie = ties.find(({ provider, place, installationId }) => provider === record.door && place === record.placeKey && installationId === deps.account(record));
    return tie !== undefined && conversationNow(conversation) === conversationNow(tie.conversation) ? tie : null;
  }

  /** Everybody who wrote in a tied place, and everybody with a grant there, by key. */
  function known(now: TiedPlaces): ReadonlyMap<string, Asker> {
    const found = new Map<string, Asker>();
    const add = (tie: Tie, personId: string, name: string | null, grant: ForeignMessageAsker | null = null): void => {
      const key = keyOf(tie.id, personId);
      const before = found.get(key);
      // A store that knows no name keeps the id in its place. The newest name counts.
      const personName = name === null || name === '' || name === personId ? before?.personName ?? null : name;
      found.set(key, { tie, personId, personName, grant: before?.grant ?? grant });
    };
    const ties = new Map(now.ties.map((tie) => [tie.id, tie]));
    for (const grant of listForeignMessageAskers()) {
      const tie = ties.get(grant.tieId);
      if (tie !== undefined) add(tie, grant.personId, grant.personName, grant);
    }
    for (const tie of now.ties) {
      for (const { writer, writerId } of tie.recent ?? []) if (writer !== null && writerId !== undefined) add(tie, writerId, writer);
    }
    for (const { tie, message: { writer } } of now.messages) if (!writer.owner) add(tie, writer.id, writer.name);
    for (const record of listLiveForeignMessages()) {
      const tie = tieOf(record, now);
      if (tie !== null) add(tie, record.writerId, record.writerName);
    }
    return found;
  }

  /** For the page, in an order that changes only when a person or a name does. */
  const askers = (now: TiedPlaces): ToApproveAsker[] => [...known(now)]
    .map(([key, { tie, personId, personName, grant }]): ToApproveAsker => ({
      key, service: tie.provider, personId, personName, placeLabel: tie.placeLabel, since: grant === null ? null : new Date(grant.sinceMs).toISOString(),
    }))
    .sort((a, b) => compare(a.placeLabel, b.placeLabel) || compare(a.personName ?? '', b.personName ?? '') || compare(a.personId, b.personId) || compare(a.key, b.key));

  const mayStart = (tieId: string, personId: string): boolean =>
    listForeignMessageAskers().some((grant) => grant.tieId === tieId && grant.personId === personId);

  /** The switch on the card of a message. */
  function workOf(record: ForeignMessageRecord, now: TiedPlaces): Pick<ToApproveEntry, 'work'> {
    const tie = tieOf(record, now);
    return tie === null ? {} : { work: { key: keyOf(tie.id, record.writerId), placeLabel: tie.placeLabel, on: mayStart(tie.id, record.writerId) } };
  }

  /** Switches it on or off for one key of the feed. Null: done. */
  async function change(body: Record<string, unknown>): Promise<GateResult | null> {
    const { asker, mayStartWork, ...rest } = body;
    if (typeof asker !== 'string' || typeof mayStartWork !== 'boolean' || Object.keys(rest).length > 0) return BAD_PEOPLE;
    if (!mayStartWork) {
      const grant = listForeignMessageAskers().find(({ tieId, personId }) => keyOf(tieId, personId) === asker);
      if (grant !== undefined && deleteForeignMessageAsker(grant.id)) deps.log(grant.id, 'work_off');
      return null;
    }
    const person = known(await places()).get(asker);
    if (person === undefined) return NO_ASKER;
    const { tie, personId, personName } = person;
    const id = putForeignMessageAsker({
      id: deps.newId().replace(/^m-/, 'w-'), tieId: tie.id, door: tie.provider, account: tie.installationId, placeKey: tie.place, placeLabel: tie.placeLabel,
      personId, personName, sinceMs: deps.now(),
    });
    deps.log(id, 'work_on');
    return null;
  }

  /** Ends the grants of one place, or of all places of an account. */
  function forget(door: string, account: string, placeKey?: string): void {
    for (const grant of listForeignMessageAskers()) {
      if (grant.door === door && grant.account === account && (placeKey === undefined || grant.placeKey === placeKey)) deleteForeignMessageAsker(grant.id);
    }
  }

  /** A list of the installed accounts was read. True when the accounts on it are not the ones of the last list. */
  function accounts(installs: readonly { readonly provider: string; readonly workspaceId: string }[]): boolean {
    const before = listed;
    const next = new Set(installs.map(({ provider, workspaceId }) => `${provider}|${workspaceId}`));
    listed = next;
    for (const grant of listForeignMessageAskers()) {
      if (!isListed(grant.door, grant.account) && deleteForeignMessageAsker(grant.id)) deps.log(grant.id, 'work_gone');
    }
    return before === null || before.size !== next.size || [...next].some((key) => !before.has(key));
  }

  return {
    accounts,
    /** Whoever runs the connected chats says what is connected. */
    readTiedPlaces(next: TiedPlacesSource): void {
      source = next;
    },
    places,
    askers,
    workOf,
    mayStart,
    change,
    forget,
  };
}
