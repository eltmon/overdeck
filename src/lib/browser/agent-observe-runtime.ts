/**
 * Shared seams of agent browser observe and environment (PAN-6043, P7 of the browser epic
 * PAN-6035, PRD §5.2): the runtime the observe routes hand to each feature module, the profile
 * data rule (D-3), where P7 writes files (D-16), the extra-header deny-list (D-8) and helper
 * pages in a tab's own context.
 *
 * P7 writes only to the capture folder (`<home>/tmp/browser-captures/<agent>/`), the agent
 * download folder, and a `browser_download path` the caller names inside its own roots.
 */
import { constants as fsConstants } from 'node:fs';
import { access, mkdir, realpath as fsRealpath } from 'node:fs/promises';
import path from 'node:path';

import type { Page } from 'playwright-core';

import type { AgentBrowser, TargetTab } from './agent-browser.js';
import { ownedSites } from '../fleet/owner-assign.js';
import { insideUploadRoots, type BrowserCaller } from './agent-caller.js';
import { BrowserAgentError } from './agent-refs.js';
import type { AgentSessions } from './agent-sessions.js';
import type { ServerTab } from './host-types.js';
import { helperPageFor } from './desktop/native-unsupported.js';

export interface ObserveRuntime {
  readonly browser: AgentBrowser;
  readonly sessions: AgentSessions;
  readonly overdeckHome: () => string;
  readonly realpath?: (path: string) => Promise<string>;
  readonly now?: () => number;
  /** Where request_secret delivers this caller's secret files (D-8); null when unknown. */
  readonly secretDir?: (caller: BrowserCaller) => string | null;
}

/** D-3: an agent may not read or change profile data on a tab of another profile. The operator always may. */
export function denyForeignData(caller: BrowserCaller, target: TargetTab): void {
  if (caller.kind === 'operator' || !target.foreignProfile) return;
  throw new BrowserAgentError(
    'browser_profile_data_denied',
    `This tab uses ${target.snapshot.profileId}. Agents cannot read or change its cookies, storage, clipboard, captured requests, request handling, environment or downloads. Open your own tab with browser_open.`,
  );
}

/**
 * PAN-8213: whether an address is one that this caller may see in the records of a tab. A vendor whose write access has one
 * owner is none for an agent, also when the tab shows another site now. Requests there can carry the operator's sign-in.
 */
export function visibleTo(caller: BrowserCaller): (url: string) => boolean {
  if (caller.kind === 'operator') return () => true;
  const owned = ownedSites();
  return (url) => !/^(https?|wss?):/i.test(url) || !owned(url);
}

/** Keeps a path segment to letters, digits, `_`, `.` and `-` (as `saveCapture` does). */
export const safeSegment = (part: string) => part.replace(/[^\w.-]/g, '_');

/** The capture folder of a caller: `<home>/tmp/browser-captures/<agent id | operator>`. */
export function captureDir(rt: Pick<ObserveRuntime, 'overdeckHome'>, caller: BrowserCaller): string {
  const who = caller.kind === 'agent' ? caller.agentId : 'operator';
  return path.join(rt.overdeckHome(), 'tmp', 'browser-captures', safeSegment(who));
}

/** A new capture file path (the folder is created 0700): `<capture dir>/<tabId>-<epoch ms>.<ext>`. */
export async function captureFilePath(
  rt: Pick<ObserveRuntime, 'overdeckHome' | 'now'>,
  caller: BrowserCaller,
  tabId: string,
  ext: string,
): Promise<string> {
  const dir = captureDir(rt, caller);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const now = (rt.now ?? Date.now)();
  return path.join(dir, `${safeSegment(tabId)}-${now}.${safeSegment(ext)}`);
}

const WRITE_DENIED = 'You can save files only inside your workspace or ~/.overdeck/tmp.';

/**
 * D-16: where a caller may create a file. `requested` must be absolute and must not exist, and
 * for an agent its real folder must lie inside the caller's roots. Answers the path to create,
 * with the folder resolved; the caller still creates the file exclusively.
 */
export async function resolveAgentWritePath(
  rt: Pick<ObserveRuntime, 'realpath'>,
  caller: BrowserCaller,
  requested: string,
): Promise<string> {
  if (!path.isAbsolute(requested)) {
    throw new BrowserAgentError('browser_write_path_denied', `${WRITE_DENIED} Give an absolute path; ${requested} is relative.`);
  }
  const realpath = rt.realpath ?? ((target: string) => fsRealpath(target));
  const dir = await realpath(path.dirname(requested)).catch(() => {
    throw new BrowserAgentError('bad_request', `The folder does not exist: ${path.dirname(requested)}`);
  });
  if (caller.kind === 'agent') {
    const roots = await Promise.all(caller.uploadRoots.map((root) => realpath(root).catch(() => root)));
    if (!insideUploadRoots(caller, dir, roots)) throw new BrowserAgentError('browser_write_path_denied', WRITE_DENIED);
  }
  const file = path.join(dir, path.basename(requested));
  const exists = await access(file, fsConstants.F_OK).then(
    () => true,
    () => false,
  );
  if (exists) throw new BrowserAgentError('bad_request', `${requested} exists.`);
  return file;
}

/** D-8: request headers agents may never set. */
const DENIED_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'keep-alive',
  'expect',
  'cookie',
  'cookie2',
]);

const deniedHeader = (name: string) => {
  const lower = name.trim().toLowerCase();
  return DENIED_HEADERS.has(lower) || lower.startsWith('proxy-') || lower.startsWith('sec-') || lower.startsWith(':');
};

/** D-8: refuses a header name on the deny-list (case-insensitive) with `bad_request`. */
export function checkHeaderNames(names: Iterable<string>): void {
  for (const name of names) {
    if (deniedHeader(name)) throw new BrowserAgentError('bad_request', `Overdeck does not let agents set the ${name} header.`);
  }
}

/**
 * Runs `work` on a short-lived page in the tab's own context and closes it afterwards. It never
 * becomes a tab. PAN-6050 (D-8): a native desktop tab's helper page is the engine's scratch page.
 */
export async function withHelperPage<A>(tab: ServerTab, work: (page: Page) => Promise<A>): Promise<A> {
  const page = await helperPageFor(tab);
  try {
    return await work(page);
  } finally {
    await page.close().catch(() => undefined);
  }
}
