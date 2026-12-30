import type { Conversation } from '../CommandDeck/ConversationList';
import type { Harness } from './ModelPicker';

export async function resumeConversation(
  name: string,
  model?: string,
  effort?: string,
  harness?: Harness,
  sendResumeContract = true,
): Promise<Conversation> {
  const res = await fetch(`/api/conversations/${encodeURIComponent(name)}/resume`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, effort, harness, sendResumeContract }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: string } | null;
    throw new Error(body?.error || `Failed to resume conversation (${res.status})`);
  }
  return res.json();
}

async function postResume(name: string, body: object): Promise<void> {
  const res = await fetch(`/api/conversations/${encodeURIComponent(name)}/resume`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.ok) return;
  const answer = await res.json().catch(() => null) as { error?: string } | null;
  throw new Error(answer?.error || `Overdeck could not continue (${res.status})`);
}

/** PAN-7429: continue the messages that failed on an expired Codex sign-in. No message is sent again. */
export const continueAfterSignIn = (name: string): Promise<void> => postResume(name, { afterSignIn: true });

/** PAN-8132: start a conversation that waits for a sign-in, with its kept message. */
export const startWithoutSignIn = (name: string): Promise<void> => postResume(name, { withoutSignIn: true });
