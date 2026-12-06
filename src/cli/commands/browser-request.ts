/**
 * Shared request and print helpers for the `pan browser` verbs (PAN-6037; split out of
 * browser.ts by PAN-6044 so browser-profiles.ts and browser-sites.ts reuse them without an
 * import cycle). browser.ts re-exports every one.
 */
import { callDashboard, isDashboardUnreachable } from './dashboard-call.js';

const NOT_RUNNING = 'The dashboard is not running. Start it with `pan up`.';

export interface FailureBody {
  readonly error?: unknown;
  readonly message?: unknown;
  readonly fixCommand?: unknown;
}

/** Prints a failure: its message, then a `Fix:` line when the body names a fix. */
export function printFailure(body: FailureBody | null, status: number): void {
  const message = typeof body?.message === 'string' ? body.message : typeof body?.error === 'string' ? body.error : `HTTP ${status}`;
  console.error(message);
  if (typeof body?.fixCommand === 'string' && body.fixCommand !== '') console.error(`Fix: ${body.fixCommand}`);
  process.exitCode = 1;
}

/** Calls a browser route; returns its JSON body, or null after printing the failure. */
export async function browserRequest(
  path: string,
  init: { readonly method: string; readonly body?: unknown },
): Promise<{ status: number; body: unknown } | null> {
  let response: Response;
  try {
    response = await callDashboard(path, init);
  } catch (error) {
    if (!isDashboardUnreachable(error)) throw error;
    console.error(NOT_RUNNING);
    process.exitCode = 1;
    return null;
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    printFailure(body as FailureBody | null, response.status);
    return null;
  }
  return { status: response.status, body };
}

export interface TabSnapshot {
  readonly tabId: string;
  readonly owner: { readonly kind: string; readonly name?: string; readonly issueId?: string };
  readonly navStatus: { readonly _tag: string; readonly url?: string; readonly title?: string; readonly description?: string };
  readonly lifecycle: { readonly _tag: string; readonly reason?: string };
  readonly hidden: boolean;
}

function ownerLabel(owner: TabSnapshot['owner']): string {
  if (owner.kind === 'conversation') return `conversation ${owner.name}`;
  if (owner.kind === 'issue') return `issue ${owner.issueId}`;
  return 'floating';
}

export function tabLine(tab: TabSnapshot): string {
  const state = tab.lifecycle.reason ? `${tab.lifecycle._tag}(${tab.lifecycle.reason})` : tab.lifecycle._tag;
  const status = tab.navStatus._tag === 'LoadFailed' ? ` [${tab.navStatus.description}]` : '';
  const where = tab.navStatus.url ?? 'about:blank';
  const title = tab.navStatus.title ? `  ${tab.navStatus.title}` : '';
  return `${tab.tabId}  ${state}  ${ownerLabel(tab.owner)}${tab.hidden ? ' (hidden)' : ''}  ${where}${status}${title}`;
}

export const tabPath = (tabId: string, verb?: string) => `/api/browser/tabs/${encodeURIComponent(tabId)}${verb ? `/${verb}` : ''}`;

/** Runs a tab verb and prints the resulting snapshot. */
export async function tabVerb(path: string, body: unknown, json?: boolean): Promise<void> {
  const answer = await browserRequest(path, { method: 'POST', body });
  if (!answer) return;
  const tab = answer.body as TabSnapshot;
  console.log(json ? JSON.stringify(tab, null, 2) : tabLine(tab));
}

