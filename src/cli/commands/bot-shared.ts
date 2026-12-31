/**
 * Shared pieces of the `pan bot` verbs (PAN-6364): the injected deps, the
 * bot-task row and candidate shapes the `/api/bot-tasks` routes answer with,
 * and the call helper that prints a refusal with its code and, for
 * `ambiguous-bot` / `unknown-bot`, the connected bots. See cli/bot.mdx.
 *
 * Runner modules import this file statically; `bot.ts` loads the runners with
 * `await import(...)`, so nothing here imports `bot.ts`.
 */

import type { BotDirectoryCandidate } from '@overdeck/contracts';

export interface BotCliDeps {
  callDashboard(path: string, init: { method: string; body?: unknown }): Promise<Response>;
  stdout(line: string): void;
  stderr(line: string): void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  now(): number;
}

export interface BotCandidate { clientId: string; name: string; product: string | null; level: string; lastUsedAt: string | null }

export interface BotTaskRow {
  id: string;
  bot: { clientId: string; name: string };
  sender: { kind: 'agent' | 'conversation' | 'operator'; id: string | null; label: string };
  status: 'queued' | 'claimed' | 'done' | 'failed' | 'expired';
  text: string;
  files: { index: number; name: string; bytes: number }[];
  createdAt: string; expiresAt: string; claimedAt: string | null; reportedAt: string | null;
  report: { text: string | null; links: string[]; reason: string | null } | null;
  delivery: { state: string; error: string | null };
}

export const NOT_RUNNING = 'The dashboard is not running. Start it with pan up.';
export const BOT_CLIENT_ID = /^odc_[0-9a-f]{32}$/;

type RefusalBody = { error?: string; code?: string; candidates?: unknown } | null;

/** Calls the dashboard; on a refusal or an unreachable dashboard prints why and returns 1. */
export async function callBot(
  deps: BotCliDeps,
  path: string,
  init: { method: string; body?: unknown },
  onRefusal?: (body: { error?: string; code?: string } | null) => void,
): Promise<Response | 1> {
  const { isDashboardUnreachable } = await import('./dashboard-call.js');
  let response: Response;
  try {
    response = await deps.callDashboard(path, init);
  } catch (error) {
    if (!isDashboardUnreachable(error)) throw error;
    deps.stderr(NOT_RUNNING);
    return 1;
  }
  if (response.ok) return response;
  const body = await printRefusal(deps, response);
  onRefusal?.(body);
  return 1;
}

/** Prints a refusal body: `<error> (<code>)`, then the candidate list when the body has one. Returns the parsed body. */
export async function printRefusal(deps: BotCliDeps, response: Response): Promise<{ error?: string; code?: string } | null> {
  const body = await response.json().catch(() => null) as RefusalBody;
  const error = typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`;
  deps.stderr(`${error}${typeof body?.code === 'string' ? ` (${body.code})` : ''}`);
  if (body?.code === 'ambiguous-bot' && Array.isArray(body.candidates) && (body.candidates as { kind?: unknown }[])[0]?.kind !== undefined) {
    // PAN-8186: the answer of /api/managed-bots/find, whose candidates are managed and connected bots.
    for (const { id, kind, name, handle, host, status } of body.candidates as BotDirectoryCandidate[]) {
      deps.stderr(`  ${id}  ${name}${handle === null ? '' : ` (@${handle})`}  ${kind}${host === null ? '' : ` on ${host}`}${status === null ? '' : `, ${status}`}`);
    }
    deps.stderr('Pass an id as <bot> to pick one.');
  } else if (Array.isArray(body?.candidates)) {
    const candidates = body.candidates as BotCandidate[];
    if (candidates.length === 0) {
      deps.stderr('No bot is signed in to this machine. Connect one first (see configuration/mcp.mdx).');
    } else {
      deps.stderr('Connected bots:');
      for (const { clientId, name, product, level, lastUsedAt } of candidates) {
        deps.stderr(`  ${clientId}  ${name}${product !== null && product !== name ? ` (${product})` : ''}  level ${level}  last used ${lastUsedAt ?? 'never'}`);
      }
      deps.stderr('Pass a client id as <bot> to pick one.');
    }
  }
  return body;
}
