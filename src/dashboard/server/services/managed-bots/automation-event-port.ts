/**
 * PAN-8192: where the doors of the server hand in what happened, for the rules of the managed bots. The GitHub webhook, the trigger
 * hook and the connected chats import only this small file. `automation-events.ts` stands behind it on the primary dashboard; on a
 * peer, which shares its database, nobody does.
 */
import type { ManagedBotRuleEventSource, ManagedBotRuleSubject } from '@overdeck/contracts';

/** One thing that happened, whatever told Overdeck. Who hands it in has verified the sender already. */
export interface ManagedBotIncomingEvent {
  readonly source: ManagedBotRuleEventSource;
  /** Names it among everything of its source. The same thing told twice has the same key. */
  readonly key: string;
  readonly subject: ManagedBotRuleSubject;
  /** Where it happened: a repository, with its code or its tickets, or a project. `botId`: in an account of this one bot (PAN-8197). */
  readonly place: { readonly repository: string; readonly part: 'code' | 'tickets' } | { readonly projectKey: string; readonly botId?: string };
  /** What somebody wrote, as it came. */
  readonly text: string;
}

/** A webhook at the address of a rule, after its secret, and its signature when it has one, were right. */
export interface ManagedBotWebhookEvent {
  readonly signature: 'github' | 'stripe' | 'composio' | 'unsigned';
  /** From a header nobody signs, or from the body of Stripe. */
  readonly eventType: string | null;
  readonly rawBody: Buffer;
}

export interface ManagedBotRuleEvents {
  /** Stores a run for each rule the event is for, before it resolves. It rejects when that failed, so that the sender tries again. */
  receive(event: ManagedBotIncomingEvent): Promise<{ readonly runs: number }>;
  /** A delivery of the GitHub App, with a right signature. */
  receiveGitHub(eventType: string, payload: unknown): Promise<void>;
  /** The answer for the sender. It says nothing about the rule beyond whether it was taken. */
  receiveWebhook(ruleId: string, event: ManagedBotWebhookEvent): Promise<{ status: number; body: Record<string, unknown> }>;
}

let current: ManagedBotRuleEvents | null = null;

export const currentManagedBotEvents = (): ManagedBotRuleEvents | null => current;

export function setCurrentManagedBotEvents(events: ManagedBotRuleEvents | null): void {
  current = events;
}

/** An event of Composio with a right signature, for the connected app that it names (PAN-8197, `apps-grants.ts`). */
export type ManagedBotAppEventDoor = (event: { readonly id: string; readonly rawBody: Buffer }) => Promise<{ status: number; body: Record<string, unknown> }>;

let currentApps: ManagedBotAppEventDoor | null = null;

export const currentManagedBotAppEvents = (): ManagedBotAppEventDoor | null => currentApps;

export function setCurrentManagedBotAppEvents(door: ManagedBotAppEventDoor | null): void {
  currentApps = door;
}
