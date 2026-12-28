/** Why a project's issue list may miss issues (PAN-7251); see `ProjectData.scan`. */
export type ProjectScanGap = 'waiting' | 'deferred' | 'failed' | 'asleep';

/** The words for such a list: never a zero. */
export const SCAN_WORDS: Readonly<Record<ProjectScanGap, { short: string; line: string }>> = {
  waiting: { short: 'loading', line: 'Loading issues. The server is still reading this project after its start.' },
  deferred: { short: 'not read yet', line: 'Not read since the server started. Overdeck reads it when you open it.' },
  failed: { short: 'not known', line: 'The issues of this project could not be read. The server tries again every few minutes.' },
  asleep: { short: 'asleep', line: 'This project is asleep, so its issues were not read since the start of the server.' },
};

/** The time of a scan: `06:12`, with the date when it was on another day. */
export function scanTime(iso: string, now = new Date()): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return at.toDateString() === now.toDateString() ? time : `${at.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

const KEPT_WORDS: Readonly<Record<ProjectScanGap, string>> = {
  waiting: 'being checked', deferred: 'read again when you open it', failed: 'could not be checked', asleep: 'asleep',
};

/** The mark on a list from before the server's start: "as of 06:12, being checked". */
export function keptWords(scan: ProjectScanGap, keptAt: string): string {
  return `as of ${scanTime(keptAt)}, ${KEPT_WORDS[scan]}`;
}

/** What a project waits for that the limit for looks at GitHub refused, and until when (PAN-7499). Without a time once it has passed. */
export function nextTryWords(nextTryAt: string, nowMs: number): string {
  const seconds = Math.ceil((Date.parse(nextTryAt) - nowMs) / 1_000);
  if (!(seconds > 0)) return 'waiting for GitHub';
  const [count, unit] = seconds < 90 ? [seconds, 'second'] : [Math.round(seconds / 60), 'minute'];
  return `waiting for GitHub, next try in ${count} ${unit}${count === 1 ? '' : 's'}`;
}
