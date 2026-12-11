/**
 * PAN-6365 WI-1: the Bots page's client for bot tasks. It calls the PAN-6363 routes
 * `POST /api/bot-tasks` (send a task as the operator) and `GET /api/bot-tasks?bot=<clientId>`
 * (the bot's tasks, newest first). Every request names the bot by its OAuth client id.
 */
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import { type ApiResult, isOk } from '../Settings/anywhere/anywhereApi';

export type BotTaskStatus = 'queued' | 'claimed' | 'done' | 'failed' | 'expired';

/** Mirrors `senderView` in src/dashboard/server/services/bot-tasks.ts (PAN-6363 FR-7). */
export interface BotTaskRow {
  id: string;
  bot: { clientId: string; name: string };
  sender: { kind: 'agent' | 'conversation' | 'operator'; id: string | null; label: string };
  status: BotTaskStatus;
  text: string;
  files: Array<{ index: number; name: string; bytes: number }>;
  createdAt: string;
  expiresAt: string;
  claimedAt: string | null;
  reportedAt: string | null;
  report: { text: string | null; links: string[]; reason: string | null } | null;
  delivery: { state: string; error: string | null };
}

export function botTasksQueryKey(clientId: string) {
  return ['bot-tasks', clientId] as const;
}

async function readResult<T>(response: Response): Promise<ApiResult<T>> {
  const body = (await response.json().catch(() => null)) as T | null;
  return { status: response.status, body };
}

/** D-8: `<error> (<code>)`, else `<error>`, else `Request failed (<status>)`. */
export function refusalText(result: ApiResult<unknown>): string {
  const body = result.body as { error?: unknown; code?: unknown } | null;
  if (typeof body?.error === 'string') {
    return typeof body.code === 'string' ? `${body.error} (${body.code})` : body.error;
  }
  return `Request failed (${result.status})`;
}

/** `GET /api/bot-tasks?bot=<clientId>`; a non-2xx answer throws an Error whose message is the refusal text. */
export async function loadBotTasks(clientId: string): Promise<BotTaskRow[]> {
  const result = await readResult<{ tasks?: BotTaskRow[] }>(
    await fetch(`/api/bot-tasks?bot=${encodeURIComponent(clientId)}`),
  );
  if (!isOk(result)) throw new Error(refusalText(result));
  return result.body.tasks ?? [];
}

/** `POST /api/bot-tasks`. `files` is left out of the body when empty. */
export async function sendBotTask(input: {
  bot: string;
  text: string;
  files: string[];
  expiresInHours: number;
}): Promise<ApiResult<{ task: BotTaskRow }>> {
  const body = {
    bot: input.bot,
    text: input.text,
    ...(input.files.length > 0 ? { files: input.files } : {}),
    expiresInHours: input.expiresInHours,
  };
  return readResult(await fetch('/api/bot-tasks', {
    method: 'POST',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify(body),
  }));
}
