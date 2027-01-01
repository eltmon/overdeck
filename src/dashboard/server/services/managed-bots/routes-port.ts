/**
 * PAN-8194: where the connected chats and trackers hand in a message for a named bot. They import only this small file.
 * `routes-thread.ts` stands behind it on the primary dashboard; on a peer, which shares its database, nobody does, and
 * every message goes where it went before.
 */
import type { ManagedBotRouteProvider } from '@overdeck/contracts';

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
}

export interface ManagedBotRouteMatch {
  readonly kind: 'bot';
  readonly routeId: string;
  readonly botId: string;
  readonly botName: string;
  readonly projectKey: string | null;
  readonly message: ManagedBotRouteMessage;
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
  /** Gives the stored message to the bot, now with its thread and its files. A text says why the bot did not get it. */
  deliver(turnId: string, text: string, files: readonly ManagedBotRouteFile[]): Promise<string | null>;
}

let current: ManagedBotRoutePort | null = null;

export const currentManagedBotRoutes = (): ManagedBotRoutePort | null => current;

export function setCurrentManagedBotRoutes(routes: ManagedBotRoutePort | null): void {
  current = routes;
}
