/**
 * Homebrew's bin directories on the dashboard's PATH (PAN-6557).
 *
 * A desktop app opened from Finder gives its server a short PATH. The prerequisite check still
 * finds a Homebrew tool through a login shell, but `src/lib/tmux.ts` spawns `tmux` by name, so the
 * card could call a tool installed that the dashboard cannot start.
 */
const HOMEBREW_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];

/**
 * PATH with Homebrew's bin directories appended on macOS; unchanged elsewhere. They are appended so
 * the tools the dashboard already resolves stay the same, and they are not checked for existence, so
 * a Homebrew installed later works without a restart.
 */
export function withHomebrewDirs(pathValue: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'darwin') return pathValue;
  const parts = pathValue.split(':').filter(Boolean);
  const missing = HOMEBREW_BIN_DIRS.filter((dir) => !parts.includes(dir));
  return missing.length === 0 ? pathValue : [...parts, ...missing].join(':');
}
