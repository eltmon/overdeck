/**
 * PAN-6058: the plan-usage account actions the drill-in, its dialogs and the
 * machine selector call. Each wrapper answers `{ ok: true, body }` or
 * `{ ok: false, error, status, retryable }` and never throws, so callers
 * render the server's fixed error text. Every mutation is admin-only on the
 * server (an operator click in the browser, never an agent or a phone) and
 * carries the dashboard session's CSRF header, like every other mutation.
 */
import type { PlanUsageSnapshot } from '@overdeck/contracts';

import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';

export type ActionResult<T> =
  | { ok: true; body: T }
  | { ok: false; error: string; status: number; retryable: boolean };

/** A live conversation that may still use the account a switch or swap moved away from. */
export interface StillOnOldConversation {
  name: string;
  title: string | null;
  busy: boolean;
}

export interface SwitchResult {
  snapshot: PlanUsageSnapshot | null;
  changed: boolean;
  stillOnOld: StillOnOldConversation[];
  note: string | null;
}

export interface RestartResult {
  restarted: string[];
  busy: string[];
  gone: string[];
  failed: string[];
  note?: string;
}

export interface RedeemResult {
  outcome: 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed';
  message: string;
  snapshot: PlanUsageSnapshot | null;
}

export interface MachineUsageRow {
  environmentId: string;
  label: string;
  self: boolean;
  state: string;
  snapshot: PlanUsageSnapshot | null;
  error: string | null;
}

type Provider = 'claude' | 'codex';

async function request<T>(path: string, init?: RequestInit): Promise<ActionResult<T>> {
  const res = await fetch(path, init).catch(() => null);
  if (!res) return { ok: false, error: 'Could not reach the dashboard', status: 0, retryable: false };
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const error = typeof json?.['error'] === 'string' ? json['error'] : `Request failed (${res.status})`;
    return { ok: false, error, status: res.status, retryable: json?.['retryable'] === true };
  }
  return { ok: true, body: json as T };
}

async function post<T>(path: string, body: unknown): Promise<ActionResult<T>> {
  const headers = await dashboardMutationJsonHeaders().catch(() => null);
  if (!headers) return { ok: false, error: 'Dashboard session unavailable; reload the page', status: 0, retryable: false };
  return request<T>(path, { method: 'POST', headers, body: JSON.stringify(body) });
}

/** Pin an account (null: automatic order). */
export function switchAccount(input: { provider: Provider; accountKey: string | null }): Promise<ActionResult<SwitchResult>> {
  return post('/api/plan-usage/accounts/switch', input);
}

/** Restart the named conversations that are idle; busy ones are reported. */
export function restartSessions(names: string[]): Promise<ActionResult<RestartResult>> {
  return post('/api/plan-usage/accounts/restart-sessions', { names });
}

/** Open a sign-in terminal; answers its session name for `popoutTerminal`. */
export function startSignIn(input: { provider: Provider; target: 'native' | 'pool' }): Promise<ActionResult<{ sessionName: string }>> {
  return post('/api/plan-usage/accounts/sign-in', input);
}

export function nativeSwap(input: { provider: Provider; phase: 'begin' }): Promise<ActionResult<{ ok: true }>>;
export function nativeSwap(input: { provider: Provider; phase: 'finish' }): Promise<ActionResult<{ changed: boolean; stillOnOld: StillOnOldConversation[] }>>;
export function nativeSwap(input: { provider: Provider; phase: 'begin' | 'finish' }): Promise<ActionResult<unknown>> {
  return post('/api/plan-usage/accounts/native-swap', input);
}

/** Redeem one Codex reset credit; a retry must reuse the same idempotency key. */
export function redeemResetCredit(input: { accountKey: 'codex:native'; idempotencyKey: string }): Promise<ActionResult<RedeemResult>> {
  return post('/api/plan-usage/reset-credits/redeem', input);
}

/**
 * Open a sign-in terminal window. TerminalPanel loads on demand, so the phone
 * view (`/m`, which shows these components read-only) never bundles it.
 */
export async function openSignInTerminal(sessionName: string, title: string): Promise<void> {
  const { popoutTerminal } = await import('../TerminalPanel');
  popoutTerminal(sessionName, title);
}

/** Every machine's plan usage, this machine first (read on demand, never polled). */
export function loadMachineUsage(): Promise<ActionResult<{ machines: MachineUsageRow[] }>> {
  return request('/api/plan-usage/machines');
}
