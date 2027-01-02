/**
 * PAN-8186 WI-3: the Bots page's client for the bot directory, `/api/managed-bots`. The server
 * checks every field and resolves every default; `previewManagedBot` shows what it would save.
 *
 * Every change carries an operation id. A request that got no answer keeps its id, so the retry of
 * the same change is answered with the first result instead of being done twice.
 */
import type {
  BotDirectory,
  ManagedBotEdit,
  ManagedBotEntry,
  ManagedBotError,
  ManagedBotInput,
  ManagedBotRuntime,
} from '@overdeck/contracts';

import { isTeammateRefusal, NO_ACCESS } from '../../lib/teammateRefusal';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';

export const MANAGED_BOTS_QUERY_KEY = ['managed-bots'] as const;
export const UNREACHABLE = 'Overdeck does not answer. Check that it runs, then try again.';

export interface ManagedBotPreview {
  host: { id: string; label: string; local: boolean };
  handle: string;
  runtime: ManagedBotRuntime;
  projects: string[];
  skills: string[];
}

export type ManagedBotFailure = Omit<ManagedBotError, 'code'> & { code: string };
export type ManagedBotAnswer<T> = { ok: true; value: T } | { ok: false; failure: ManagedBotFailure };
export type ManagedBotAction = 'pause' | 'resume' | 'archive' | 'restore' | 'items-off' | 'items-on';

/** `key`: the field of the answer that holds the value; null for the whole answer. */
export async function answerOf<T>(response: Response, key: string | null): Promise<ManagedBotAnswer<T>> {
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const value = key === null ? body : body?.[key];
  if (response.ok && value) return { ok: true, value: value as T };
  return {
    ok: false,
    failure: { ...body, code: String(body?.['code'] ?? 'request-failed'), error: String(body?.['error'] ?? `Request failed (${response.status})`) },
  };
}

export const unreachable: ManagedBotAnswer<never> = { ok: false, failure: { code: 'unreachable', error: UNREACHABLE } };

/** `status` tells a person who may not see the bots any more from an Overdeck that does not answer (null). */
export class BotDirectoryError extends Error {
  constructor(message: string, readonly status: number | null) {
    super(message);
  }
}

export async function loadBotDirectory(): Promise<BotDirectory> {
  const response = await fetch('/api/managed-bots').catch(() => null);
  if (!response) throw new BotDirectoryError(UNREACHABLE, null);
  const body = (await response.json().catch(() => null)) as (BotDirectory & { error?: string }) | null;
  if (isTeammateRefusal(response.status, body)) throw new BotDirectoryError(NO_ACCESS, response.status);
  if (!response.ok || !Array.isArray(body?.bots)) throw new BotDirectoryError(body?.error ?? `Request failed (${response.status})`, response.status);
  return body;
}

export async function previewManagedBot(bot: ManagedBotInput): Promise<ManagedBotAnswer<ManagedBotPreview>> {
  try {
    const response = await fetch('/api/managed-bots/preview', { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify({ bot }) });
    return await answerOf(response, 'preview');
  } catch {
    return unreachable;
  }
}

const unanswered = new Map<string, string>();

async function change(path: string, method: 'POST' | 'PATCH', body: Record<string, unknown>): Promise<ManagedBotAnswer<ManagedBotEntry>> {
  const request = `${method} ${path} ${JSON.stringify(body)}`;
  const operationId = unanswered.get(request) ?? crypto.randomUUID();
  unanswered.set(request, operationId);
  try {
    const response = await fetch(path, { method, headers: await dashboardMutationJsonHeaders(), body: JSON.stringify({ ...body, operationId }) });
    // A 5xx does not say whether the change was saved.
    if (response.status < 500) unanswered.delete(request);
    return await answerOf(response, 'bot');
  } catch {
    return unreachable;
  }
}

export const createManagedBot = (bot: ManagedBotInput) => change('/api/managed-bots', 'POST', { bot });

export const editManagedBot = (bot: ManagedBotEntry, changes: ManagedBotEdit) =>
  change(`/api/managed-bots/${bot.id}`, 'PATCH', { changes, revision: bot.revision });

export const setManagedBotState = (bot: ManagedBotEntry, action: ManagedBotAction) =>
  change(`/api/managed-bots/${bot.id}/state`, 'POST', { action, revision: bot.revision });
