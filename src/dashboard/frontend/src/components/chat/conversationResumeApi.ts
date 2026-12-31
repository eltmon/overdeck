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

/** PAN-7429: continue the messages that failed on an expired Codex sign-in. No message is sent again. */
export async function continueAfterSignIn(name: string): Promise<void> {
  const res = await fetch(`/api/conversations/${encodeURIComponent(name)}/resume`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ afterSignIn: true }),
  });
  if (res.ok) return;
  const body = await res.json().catch(() => null) as { error?: string } | null;
  throw new Error(body?.error || `Overdeck could not continue (${res.status})`);
}
