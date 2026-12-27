import type { GitHubQuotaPause } from '@overdeck/contracts';

/** The pause to explain: the one that ends last. The banner and the Flywheel page name the same one (PAN-7626). */
export function latestGitHubPause(pauses: readonly GitHubQuotaPause[]): GitHubQuotaPause | null {
  let latest: GitHubQuotaPause | null = null;
  for (const pause of pauses) {
    if (!latest || Date.parse(pause.until) > Date.parse(latest.until)) latest = pause;
  }
  return latest;
}
