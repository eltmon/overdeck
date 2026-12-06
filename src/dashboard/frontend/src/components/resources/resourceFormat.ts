/**
 * PAN-5840: shared formatting for the Held by issue table and the agent
 * groups. Bytes use decimal units, as `docker stats` prints them.
 */
export function formatDecimalBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  if (bytes >= 1e3) return `${Math.round(bytes / 1e3)} kB`;
  return `${bytes} B`;
}

/** Agent state as the Resources page words it. */
export function agentStateText(state: string): string {
  if (state === 'blocked') return 'waiting on you';
  return state;
}

/** Shorten the home directory to `~` in a path. */
export function shortenHome(path: string): string {
  return path.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, '~');
}
