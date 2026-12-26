/**
 * PAN-7057 — one door for every permission answer the dashboard sends. The
 * server refuses to allow a prompt that has waited over an hour; this asks the
 * operator to confirm, naming the wait, and only then sends the answer again
 * with the refusal's start time. A denial is never refused, so it never asks.
 *
 * The dialog lives in `DialogProvider`, which registers it here, so the plain
 * fetch helpers in `lib` can ask without a hook.
 */
import { LATE_PERMISSION_ANSWER_CODE, formatPermissionWait, type LatePermissionAnswerRefusal } from '@overdeck/contracts';

import { fetchWithTimeout } from './apiFetch';

type Confirm = (options: {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  variant: 'destructive';
}) => Promise<boolean>;

let confirmDialog: Confirm | null = null;

/** Registers the app's confirm dialog; returns the undo for the provider's unmount. */
export function setLatePermissionConfirm(confirm: Confirm): () => void {
  confirmDialog = confirm;
  return () => { if (confirmDialog === confirm) confirmDialog = null; };
}

/** The operator chose not to allow an old prompt. Nothing was sent; it still waits. */
export class LatePermissionNotConfirmed extends Error {
  constructor() {
    super('Nothing was sent. The prompt is still waiting for approval.');
  }
}

async function lateRefusal(response: Response): Promise<LatePermissionAnswerRefusal | null> {
  if (response.status !== 409) return null;
  const body = await response.clone().json().catch(() => null) as Partial<LatePermissionAnswerRefusal> | null;
  return body?.code === LATE_PERMISSION_ANSWER_CODE && typeof body.since === 'string' ? body as LatePermissionAnswerRefusal : null;
}

/** POST a permission answer; asks for the second confirmation when the server wants one. */
export async function postPermissionAnswer(url: string, body: Record<string, unknown>): Promise<Response> {
  const send = (payload: Record<string, unknown>) => fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const response = await send(body);
  const refusal = await lateRefusal(response);
  if (!refusal || !confirmDialog) return response;
  const confirmed = await confirmDialog({
    title: `This prompt has waited ${formatPermissionWait(refusal.ageMs)}`,
    message: 'The workspace may have changed since the agent asked. Check that the command is still right before you allow it.',
    confirmLabel: 'Allow anyway',
    cancelLabel: 'Keep waiting',
    variant: 'destructive',
  });
  if (!confirmed) throw new LatePermissionNotConfirmed();
  return send({ ...body, confirmedSince: refusal.since });
}
