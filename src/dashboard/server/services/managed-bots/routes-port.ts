/**
 * PAN-8194: where the connected chats and trackers hand in a message for a named bot. They import only this small file.
 * `routes-thread.ts` stands behind it on the primary dashboard; on a peer, which shares its database, nobody does, and
 * every message goes where it went before.
 */
import type { ManagedBotRouteProvider, MessageTarget } from '@overdeck/contracts';
import type { WebhookPayload } from '../../../../lib/webhook-handlers.js';

/** A person as the provider's own verified event names them. Nothing here may come from the words of a message. */
export interface ManagedBotRouteSender {
  readonly provider: ManagedBotRouteProvider;
  readonly installationId: string;
  readonly id: string;
  readonly label: string;
}

export interface ManagedBotRouteMessage {
  readonly sender: ManagedBotRouteSender;
  /** The channel, space, repository or team. */
  readonly place: string;
  /** Only the sender reads the place. */
  readonly isDirect: boolean;
  /** Empty where there are no threads. */
  readonly thread: string;
  /** The words of the sender alone: no quotation and no earlier message. Names count only at their start. */
  readonly words: string;
  /** The user ids that the message mentions before its words. */
  readonly mentioned: readonly string[];
  readonly hasFiles: boolean;
  /** A plain reply, which was not written to Overdeck by name. */
  readonly isReply: boolean;
  /** What takes the message when it names no bot: work of the thread itself, or an issue, a project or a tied conversation. */
  readonly otherwise: 'work' | 'named' | null;
  /** In a tracker, where a thread alone names no bot: the route whose bot this session of Linear talks to already. */
  readonly routeId?: string | null;
}

export interface ManagedBotRouteMatch {
  readonly kind: 'bot';
  readonly routeId: string;
  readonly botId: string;
  readonly botName: string;
  readonly projectKey: string | null;
  /** The chat that the sender has with the bot in this thread already; null when the message begins one. */
  readonly chatId: string | null;
  /** The message only says "stop", so no model reads it. */
  readonly isStop: boolean;
  readonly message: ManagedBotRouteMessage;
}

/** What the card in "To approve" shows of it. */
export const targetOfManagedBot = ({ botId, botName, projectKey, chatId }: ManagedBotRouteMatch): Pick<MessageTarget, 'projectKey' | 'bot'> => ({ projectKey, bot: { id: botId, name: botName, chat: chatId } });

/** Why the owner's yes to a card does not count for where the message goes now. Null: it counts. They said yes to one bot in one project, or to none. */
export function changedSinceCard(card: Pick<MessageTarget, 'projectKey' | 'bot'> | undefined, match: Pick<ManagedBotRouteMatch, 'botId' | 'projectKey'> | null): string | null {
  const again = 'Decline the message, and ask its writer to send it again.';
  if ((card?.bot?.id ?? null) !== (match?.botId ?? null)) return `Another bot than the one on the card gets messages from here now. ${again}`;
  return match !== null && (card?.projectKey ?? null) !== match.projectKey ? `The bot works in another project than the one on the card now. ${again}` : null;
}

/** `text` is a fixed sentence for the thread. It says nothing about bots, projects or people that the writer did not name. */
export interface ManagedBotRouteRefusal {
  readonly kind: 'refused';
  readonly code: 'ambiguous' | 'unknown-bot' | 'not-here' | 'no-access' | 'bot-unavailable' | 'empty';
  readonly text: string;
}

export interface ManagedBotRouteRequest {
  readonly eventId: string;
  /** The entry of To approve that let it through; null for the owner. */
  readonly entryId: string | null;
  /** Where the relay of the chat knows the thread. */
  readonly roomKey: string;
  readonly subject?: string | null;
  readonly head?: string | null;
  readonly title: string;
  /** Complete enough to be sent as it is when Overdeck stops before `deliver`. */
  readonly text: string;
}

export interface ManagedBotRouteFile {
  readonly name: string;
  readonly type: string;
  readonly bytes: Buffer;
}

export interface ManagedBotRoutePort {
  /** Which bot the message is for. Null: none, and the message goes where it went before. Changes nothing. */
  resolve(message: ManagedBotRouteMessage): Promise<ManagedBotRouteMatch | ManagedBotRouteRefusal | null>;
  /** Stores the message before this resolves. Rejects when it could not be stored, so that the event comes again. */
  accept(match: ManagedBotRouteMatch, request: ManagedBotRouteRequest): Promise<{
    readonly turnId: string;
    /** The same event was taken before; there is nothing more to do. */
    readonly replayed: boolean;
    /** The bot does not know what was said in the thread: this is its first message here, or others talk in it as well. */
    readonly needsThread: boolean;
  }>;
  /** Somebody waits for an answer of this bot in this thread already. */
  hasJob(match: ManagedBotRouteMatch): boolean;
  /** Ends what the bot does for this person in this thread. False when there is nothing. */
  stop(match: ManagedBotRouteMatch): Promise<boolean>;
  /** Gives the stored message to the bot, now with its thread and its files. A text says why the bot did not get it. */
  deliver(turnId: string, text: string, files: readonly ManagedBotRouteFile[]): Promise<string | null>;
}

let current: ManagedBotRoutePort | null = null;

export const currentManagedBotRoutes = (): ManagedBotRoutePort | null => current;

export function setCurrentManagedBotRoutes(routes: ManagedBotRoutePort | null): void {
  current = routes;
}

export interface ManagedBotRouteRevision {
  readonly head: string;
  /** Null: not known now. */
  readonly isCurrent: boolean | null;
  /** Of `head`, and `unknown` once another commit is the newest one. */
  readonly checks: 'passed' | 'failed' | 'running' | 'unknown';
}

/** A request on a Linear issue, as its handler knows it. */
export interface LinearBotRequest {
  readonly installationId: string;
  readonly person: { readonly id: string; readonly name: string | null };
  readonly issueId: string;
  readonly teamKey: string;
  readonly sessionId: string;
  /** Empty for a delegation without words. */
  readonly text: string;
  /** The labels of a delegated issue; none for a comment. */
  readonly labels: readonly string[];
  /** An agent, a conversation or a question has this session already. */
  readonly hasWork: boolean;
}

/** What `routes-tracker.ts` does for the webhook route and the Linear handler. */
export interface ManagedBotTrackerPort {
  /** True: the delivery was for a bot, and nothing else may act on it. Rejects when it has to come again. */
  github(delivery: { readonly event: string; readonly payload: WebhookPayload; readonly verified: boolean }): Promise<boolean>;
  /** A check or a commit came. Shows the requests again that it is about. */
  checked(event: string, payload: WebhookPayload): void;
  /** What is known of the commit that a request was written for. Null when it was about no commit. */
  revisionOf(turn: { readonly subject: string | null; readonly head: string | null }): ManagedBotRouteRevision | null;
  /** The bot that a Linear request is for. Null: none. */
  linearBot(request: LinearBotRequest): Promise<ManagedBotRouteMatch | ManagedBotRouteRefusal | null>;
  /** Ends what the bot does for this person on the issue. The text is for the session. */
  stopLinear(match: ManagedBotRouteMatch): Promise<string>;
  /** Gives a Linear request to its bot. `body` is for the session; `ephemeral` when it only says that the bot works on it. */
  askLinear(match: ManagedBotRouteMatch, request: LinearBotRequest & { readonly eventId: string; readonly entryId: string | null; readonly context: string | null; readonly url: string | null }): Promise<{ readonly body: string; readonly ephemeral: boolean }>;
}

let tracker: ManagedBotTrackerPort | null = null;

/** The same for GitHub and Linear. */
export const currentManagedBotTracker = (): ManagedBotTrackerPort | null => tracker;

export function setCurrentManagedBotTracker(port: ManagedBotTrackerPort | null): void {
  tracker = port;
}
