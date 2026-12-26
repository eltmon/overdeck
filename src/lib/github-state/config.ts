/** Raw `github_reader:` block in ~/.overdeck/config.yaml (PAN-6698). Global layer only. */
export interface YamlGitHubReaderConfig {
  mode?: string;
  essential?: boolean;
  budgets?: string;
}

/**
 * - `serve`: one reader keeps the state of every tracked repository, and everything that shows or
 *   selects by GitHub state reads it.
 * - `off`: no reader; each part of the dashboard reads GitHub itself, as before PAN-7396.
 */
export type GitHubReaderMode = 'off' | 'serve';

export interface NormalizedGitHubReaderConfig {
  mode: GitHubReaderMode;
  /** Essential callers wait behind a burst-limit pause (phase 6; nothing reads it yet). */
  essential: boolean;
  /** Whether per-caller hourly shares only warn (phase 5; nothing reads it yet). */
  budgets: 'warn' | 'enforce';
}

export const DEFAULT_NORMALIZED_GITHUB_READER: NormalizedGitHubReaderConfig = { mode: 'serve', essential: false, budgets: 'warn' };

/** Fold one layer's `github_reader:` block. An unknown value keeps the current one: a typo must not stop the dashboard. */
export function normalizeGitHubReaderConfig(
  raw: YamlGitHubReaderConfig | null | undefined,
  current: NormalizedGitHubReaderConfig,
): NormalizedGitHubReaderConfig {
  if (raw === null || typeof raw !== 'object') return current;
  const { mode, essential, budgets } = raw;
  return {
    // `shadow` compared the reader with the listings before it served (PAN-6698).
    mode: mode === 'shadow' ? 'serve' : mode === 'off' || mode === 'serve' ? mode : current.mode,
    essential: typeof essential === 'boolean' ? essential : current.essential,
    budgets: budgets === 'warn' || budgets === 'enforce' ? budgets : current.budgets,
  };
}
