/**
 * Which running conversations hold an old list of Overdeck tools (PAN-8349), by tmux session.
 *
 * Only in the memory of the dashboard: every tool server reports again each minute (`POST /api/self/mcp-tools`), so a
 * restarted dashboard knows it within a minute. A harness can start several tool servers for one session; the one that
 * was started last counts, so a session restarted by hand is current at once.
 */
import type { ToolListReport } from '../mcp/tool-list.js';

/** A report is forgotten after this long without a new one. */
export const TOOL_REPORT_KEPT_MS = 3 * 60_000;

export interface OutdatedTools {
  added: string[];
  changed: string[];
}

interface KeptReport {
  session: string;
  startedAt: number;
  at: number;
  outdated: OutdatedTools | null;
}

const reports = new Map<string, KeptReport>();

/**
 * Keep a report. `current` is the dashboard's list for this caller: a report about another list says nothing, and only
 * names of `current` are kept, so no text of an agent reaches the page.
 */
export function recordToolReport(
  tmuxSession: string,
  report: Pick<ToolListReport, 'session' | 'startedAt' | 'outdated'>,
  current: { readonly digest: string; readonly names: readonly string[] },
): void {
  const at = Date.now();
  for (const [key, kept] of reports) if (at - kept.at >= TOOL_REPORT_KEPT_MS) reports.delete(key);
  const kept = reports.get(tmuxSession);
  if (kept && kept.session !== report.session && kept.startedAt > report.startedAt) return;
  const { outdated } = report;
  const known = (names: readonly string[]): string[] => current.names.filter((name) => names.includes(name)).sort();
  const tools = outdated?.digest === current.digest ? { added: known(outdated.added), changed: known(outdated.changed) } : null;
  reports.set(tmuxSession, {
    session: report.session,
    startedAt: report.startedAt,
    at,
    outdated: tools && tools.added.length + tools.changed.length > 0 ? tools : null,
  });
}

/** The tools this session needs a restart for, at least one; null when there are none, or nothing is known. */
export function readOutdatedTools(tmuxSession: string): OutdatedTools | null {
  const kept = reports.get(tmuxSession);
  return kept && Date.now() - kept.at < TOOL_REPORT_KEPT_MS ? kept.outdated : null;
}

/** After a restart of the session: its new tool server reports for itself. */
export function forgetToolReport(tmuxSession: string): void {
  reports.delete(tmuxSession);
}
