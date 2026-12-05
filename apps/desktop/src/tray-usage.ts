/**
 * Plan-usage readout for the system tray (PAN-6058 FR-11).
 *
 * The tray asks the dashboard for `GET /api/plan-usage/tightest` (the fullest
 * window of any provider's active account; passive, so the poll never keeps
 * the plan-usage poller awake) and shows it as one line in the tooltip and
 * the menu, and on macOS as the menu-bar title once it reaches 80 %. The
 * desktop app does not import the dashboard frontend, so the duration format
 * is its own.
 */

export interface TrayTightest {
  providerName: string;
  windowLabel: string;
  usedPercent: number;
  resetsAt: string | null;
  limitReached: boolean;
}

/** The menu-bar title appears from this percent on (or when a limit is reached). */
export const TRAY_TITLE_PERCENT = 80;

function percent(tightest: TrayTightest): number {
  return tightest.limitReached ? 100 : Math.round(tightest.usedPercent);
}

/** "now", "5m", "1h 2m", "2d 4h". */
export function formatTrayDuration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** "Codex 5-hour: 92% used · resets in 1h 2m", or null. */
export function formatTrayUsage(tightest: TrayTightest | null, nowMs: number): string | null {
  if (!tightest) return null;
  const head = `${tightest.providerName} ${tightest.windowLabel}: ${percent(tightest)}% used`;
  const resetAt = tightest.resetsAt === null ? Number.NaN : Date.parse(tightest.resetsAt);
  if (Number.isNaN(resetAt)) return head;
  return `${head} · resets in ${formatTrayDuration(resetAt - nowMs)}`;
}

/** macOS menu-bar title: " 92%" at 80 % or more (or limit reached), else "". */
export function trayTitle(tightest: TrayTightest | null): string {
  if (!tightest) return "";
  const value = percent(tightest);
  return tightest.limitReached || value >= TRAY_TITLE_PERCENT ? ` ${value}%` : "";
}
