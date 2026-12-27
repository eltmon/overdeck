import { latestGitHubPause } from '../../lib/gitHubPause';
import { selectGitHubQuota, useDashboardStore } from '../../lib/store';
import { clockTime } from './FlywheelHealthStrip';

/**
 * The Flywheel header's statement that GitHub asked for a pause, and when it
 * ends (PAN-7626). The app banner explains why. An ended pause can stay in the
 * store until the next publish, so the page's clock hides it.
 */
export function FlywheelGitHubPause({ nowMs }: { nowMs: number }) {
  const quota = useDashboardStore(selectGitHubQuota);
  const pause = quota ? latestGitHubPause(quota.pauses) : null;
  if (!pause || Date.parse(pause.until) <= nowMs) return null;

  const calls = pause.family ? ` on ${pause.family} calls` : '';
  return (
    <span className="text-[11px] text-warning-foreground" data-testid="flywheel-github-pause">
      GitHub asked for a pause{calls}, which ends at {clockTime(pause.until)}
    </span>
  );
}
