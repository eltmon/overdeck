/**
 * PAN-8192: a chat message that the gate let through is also an event for the rules of the managed bots, in the project it is about.
 *
 * `chat-delegation.ts` calls it before the claim: when the event cannot be stored, the message comes again and nothing has run.
 */
import { currentManagedBotEvents, type ManagedBotIncomingEvent } from './managed-bots/automation-event-port.js';

/** What a message is about, as far as its project goes. The plans of `chat-delegation.ts` fit it. */
type Subject =
  | { readonly kind: 'issue'; readonly issueId: string }
  | { readonly kind: 'conversation' | 'bot'; readonly projectKey: string | null }
  | { readonly kind: 'reply'; readonly record: { readonly projectKey?: string | null; readonly issue?: { readonly issueId: string } | null } }
  | { readonly kind: 'text' | 'drop' | 'chosen' | 'tie' | 'ask' };

interface Deps {
  resolveProject(issueId: string): { readonly projectKey: string } | null;
  noteEvent?(event: ManagedBotIncomingEvent): Promise<void>;
}

export async function noteChatForRules(deps: Deps, provider: string, ask: { readonly installationId: string; readonly eventId: string; readonly text: string; readonly requester: string }, plan: Subject): Promise<void> {
  const projectOf = (issueId: string | undefined): string | null => (issueId === undefined ? null : deps.resolveProject(issueId)?.projectKey ?? null);
  const projectKey = plan.kind === 'issue' ? projectOf(plan.issueId) : plan.kind === 'conversation' || plan.kind === 'bot' ? plan.projectKey : plan.kind === 'reply' ? plan.record.projectKey ?? projectOf(plan.record.issue?.issueId) : null;
  if (projectKey === null) return;
  await deps.noteEvent?.({
    source: 'chat', key: JSON.stringify([provider, ask.installationId, ask.eventId]), place: { projectKey }, text: ask.text,
    subject: { event: 'message.received', actor: `${provider}:${ask.requester}`, ref: null, branch: null, head: null, url: null },
  });
}

/** Rejects when the event could not be stored. */
export async function tellManagedBotRules(event: ManagedBotIncomingEvent): Promise<void> {
  await currentManagedBotEvents()?.receive(event);
}
