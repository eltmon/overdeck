/** What `chat-delegation.ts` needs of a chat provider: its message, its record and its posts. */
import type { ChatFileFacts, ChatFileRef, ChatQuoteFacts, DelegationProvider, MessageTarget } from '@overdeck/contracts';

import type { ApprovedMessage, Passed } from './approval-gate.js';
import type { ChatFileLoader } from './chat-files.js';
import { markerOf, type ReactionTarget, type StartSign } from './chat-reactions.js';
import type { ChatButton, ChatName, ChatTexts, ChatThreadMessages } from './chat-request.js';
import type { ChatThreadRecord } from './chat-threads.js';
import type { TiePlace } from './chat-ties.js';
import type { DoorAnswer } from './delegation-conversations.js';
import type { ManagedBotRouteMessage } from './managed-bots/routes-port.js';

/** One message or click and the record it belongs to. A provider adds where it was written. */
export interface ChatAsk extends ChatFileFacts, ChatQuoteFacts {
  /** The key of the record. */
  readonly key: string;
  readonly installationId: string;
  readonly eventId: string;
  readonly deliveryId: string;
  /** The provider's id of the person. */
  readonly requester: string;
  /** The message as a person reads it, or the value of the clicked button. */
  readonly text: string;
  /**
   * The writer's own words when the message opens its thread: its answer from a tied conversation is then posted
   * in the place itself (PAN-7990). Never the text as the owner edited it.
   */
  readonly asked?: string;
  /** How the gate let it through; null while the gate still asks what it is. */
  readonly passed: Passed | null;
  /** What the owner approved; absent for a message of the owner. */
  readonly approved?: ApprovedMessage;
}

/** The message, for its reactions (PAN-8485). Its event id names the place. */
export function reactionTarget(provider: DelegationProvider, { installationId, eventId }: Pick<ChatAsk, 'installationId' | 'eventId'>): ReactionTarget {
  return { provider, installationId, eventId };
}

/** The work begins when the model of `name` got `text`; null for a text that nobody can find again. */
export function textSign(to: 'agent' | 'conversation', name: string, text: string): StartSign | null {
  const marker = markerOf(text);
  return marker === null ? null : { kind: 'message', to, name, marker };
}

/** What the gate needs to know of a message that a chat provider brings. */
export interface ChatWritten {
  readonly noModel: boolean;
  readonly target: MessageTarget;
  /** The earlier messages of the thread go with it. */
  readonly withThread: boolean;
}

export interface ChatPost {
  /** Names the post within its record; the same for a post that is made again. */
  readonly what: string;
  readonly text: string;
  readonly buttons?: readonly ChatButton[];
}

export interface ChatStopTexts {
  readonly cancelled: string;
  readonly nothingRuns: string;
  readonly stopped: (id: string) => string;
  /** The issue's agent was started from somewhere else, and keeps running. */
  readonly unfollowed: (id: string) => string;
  readonly notStopped: (id: string) => string;
  readonly conversationStopped: string;
  readonly conversationNotStopped: string;
}

/** What a provider does in its own way. `R` is its record and `A` its message. */
export interface ChatPort<A extends ChatAsk, R extends ChatThreadRecord> {
  readonly provider: DelegationProvider;
  readonly name: ChatName;
  /** Opens every log line: `slack-agent`. */
  readonly logTag: string;
  /** The caller name a message to an agent carries: `slack-reply`. */
  readonly caller: string;
  /** Stands before the event id in the key of such a message: `slack`. */
  readonly dedupPrefix: string;
  /** How many project buttons one post can hold. */
  readonly buttonsMax: number;
  readonly texts: ChatTexts;
  newRecord(ask: A, now: number): R;
  /** The message without the app's mention, to compare with a project's name. */
  plainText(ask: A): string;
  /** The messages of the thread before this one; null when there are none. Rejects when the provider refuses. */
  earlierMessages(ask: A): Promise<ChatThreadMessages | null>;
  /** Loads one file of the message. Absent: the provider names no files. */
  loadFile?(ask: A, ref: ChatFileRef): ReturnType<ChatFileLoader>;
  post(ask: A, post: ChatPost): Promise<void>;
  /** Only the person who wrote or clicked sees it. */
  tellPerson(ask: A, post: ChatPost): Promise<void>;
  /** The place and thread it was written in; null for a direct message, which never has a tie. */
  placeOf(ask: A): (TiePlace & { readonly thread: string | null }) | null;
  /** What a named bot is found by (PAN-8194): the place, the thread, and what the person wrote or mentioned first. */
  routeOf(ask: A): Pick<ManagedBotRouteMessage, 'place' | 'isDirect' | 'thread' | 'words' | 'mentioned'>;
  /** A failed post that a later try may not meet. */
  isTransient(error: unknown): boolean;
  /** Absent: "stop" is an ordinary message. */
  readonly stop?: {
    readonly texts: ChatStopTexts;
    conversation(name: string): Promise<DoorAnswer>;
    /** Every record of this provider that follows the issue. */
    runsOf(issueId: string): Promise<readonly R[]>;
  };
}
