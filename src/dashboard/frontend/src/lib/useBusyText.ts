import { waitingCallsGoOnAt, type GitHubQuotaSnapshot } from '@overdeck/contracts';

import { selectGitHubQuota, useDashboardStore } from './store';

/** "GitHub asked for a pause until 14:03" while GitHub takes no requests because they came too fast; null otherwise. */
export function gitHubPauseText(quota: GitHubQuotaSnapshot | null, now: number): string | null {
  const ends = (quota?.pauses ?? []).filter(({ kind }) => kind === 'secondary').map(waitingCallsGoOnAt).filter((at) => at > now);
  if (ends.length === 0) return null;
  const end = new Date(Math.max(...ends));
  return `GitHub asked for a pause until ${String(end.getHours()).padStart(2, '0')}:${String(end.getMinutes()).padStart(2, '0')}`;
}

/** The text of a button whose action asks GitHub: `label`, or why it takes long while it is busy (PAN-7625). */
export function useBusyText(busy: boolean, label: string): string {
  return useDashboardStore((state) => (busy ? gitHubPauseText(selectGitHubQuota(state), Date.now()) : null)) ?? label;
}
