/**
 * PAN-4278 — answer a conversation's terminal permission prompt: the server
 * re-reads the pane, checks the signature, and sends arrows + Enter.
 * PAN-6014 — lives in lib so the in-view ConversationPermissionCard can call
 * it without importing App (which would close an import cycle).
 */
import { fetchWithTimeout } from './apiFetch';
import type { TerminalPermissionChoice } from './permissionPromptView';

/** PAN-4278 — outcome of answering a conversation's terminal permission prompt. */
export interface TerminalPermissionAnswerResult {
  ok: boolean;
  status: number;
  code?: string;
  error?: string;
}

export async function respondToTerminalPermission(
  conversationName: string,
  signature: string,
  choice: TerminalPermissionChoice,
): Promise<TerminalPermissionAnswerResult> {
  // Bounded: a hung request must not leave the card's buttons disabled.
  const res = await fetchWithTimeout(`/api/conversations/${encodeURIComponent(conversationName)}/permission`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ signature, choice }),
  });
  let body: { code?: string; error?: string } = {};
  try {
    body = await res.json() as { code?: string; error?: string };
  } catch {
    // A body-less failure keeps the status alone.
  }
  return { ok: res.ok, status: res.status, code: body.code, error: body.error };
}
