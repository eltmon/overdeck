/**
 * Where a Herdr pane's shell came from (PAN-5842).
 *
 * A Herdr restore recreates every saved pane as a fresh shell a few seconds
 * after the session server starts, and drops every token (#4096). Those
 * shells are children of the server, so a shell that started within
 * RESTORE_WINDOW_MS of its parent is a restored pane. Overdeck and the
 * operator open panes later. Read from /proc; any failure answers null, and
 * null never closes a pane.
 */
import { readFile } from 'node:fs/promises';
import type { HerdrApiClient } from './herdr-api.js';

export const RESTORE_WINDOW_MS = 120_000;
/** /proc/<pid>/stat starttime unit (USER_HZ), 100 on every mainstream Linux. */
const USER_HZ = 100;
const PROBE_TIMEOUT_MS = 2_000;

export interface PaneShellOrigin {
  /** Shell started within RESTORE_WINDOW_MS of the Herdr server; null when unknown. */
  readonly restored: boolean | null;
  /** The shell has at least one child process; null when unknown. */
  readonly hasChildren: boolean | null;
}

export interface PaneShellDeps {
  readonly readText?: (path: string) => Promise<string>;
}

const UNKNOWN: PaneShellOrigin = { restored: null, hasChildren: null };

/** ppid and starttime (ticks) from /proc/<pid>/stat text; null when malformed. */
export function parseProcStat(text: string): { ppid: number; startTicks: number } | null {
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text.slice(close + 1).trim().split(/\s+/);
  if (fields.length < 20) return null;
  const ppid = Number(fields[1]);
  const startTicks = Number(fields[19]);
  return Number.isFinite(ppid) && Number.isFinite(startTicks) ? { ppid, startTicks } : null;
}

async function readHasChildren(
  shellPid: number,
  readText: (path: string) => Promise<string>,
): Promise<boolean | null> {
  try {
    const text = await readText(`/proc/${shellPid}/task/${shellPid}/children`);
    return text.trim().length > 0;
  } catch {
    return null;
  }
}

async function readRestored(
  shellPid: number,
  readText: (path: string) => Promise<string>,
): Promise<boolean | null> {
  try {
    const shell = parseProcStat(await readText(`/proc/${shellPid}/stat`));
    if (!shell) return null;
    const parent = parseProcStat(await readText(`/proc/${shell.ppid}/stat`));
    if (!parent) return null;
    const deltaMs = ((shell.startTicks - parent.startTicks) * 1000) / USER_HZ;
    return deltaMs >= 0 && deltaMs <= RESTORE_WINDOW_MS;
  } catch {
    return null;
  }
}

/** The shell pid behind a Herdr pane, via pane.process_info; null on any failure or non-positive-integer value. */
export async function readPaneShellPid(
  paneId: string,
  api: Pick<HerdrApiClient, 'call'>,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<number | null> {
  let shellPid: number | null | undefined;
  try {
    const result = await api.call<{ process_info?: { shell_pid?: number | null } }>(
      'pane.process_info',
      { pane_id: paneId },
      { timeoutMs },
    );
    shellPid = result.process_info?.shell_pid;
  } catch {
    return null;
  }
  if (typeof shellPid !== 'number' || !Number.isInteger(shellPid) || shellPid <= 0) return null;
  return shellPid;
}

/** Probe whether a Herdr pane's shell was restored and whether it has children. */
export async function readPaneShellOrigin(
  paneId: string,
  api: Pick<HerdrApiClient, 'call'>,
  deps: PaneShellDeps = {},
): Promise<PaneShellOrigin> {
  const readText = deps.readText ?? ((path: string) => readFile(path, 'utf-8'));
  const shellPid = await readPaneShellPid(paneId, api, PROBE_TIMEOUT_MS);
  if (shellPid === null) return UNKNOWN;
  const [restored, hasChildren] = await Promise.all([
    readRestored(shellPid, readText),
    readHasChildren(shellPid, readText),
  ]);
  return { restored, hasChildren };
}
