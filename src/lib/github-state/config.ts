/** Raw `github_reader:` block in ~/.overdeck/config.yaml (PAN-6698). Global layer only. */
export interface YamlGitHubReaderConfig {
  mode?: string;
  essential?: boolean;
  budgets?: string;
}

/**
 * - `off`: no store, no reader.
 * - `shadow`: the store fills and is compared with today's readers; nothing is served from it.
 * - `serve`: pull request waits read the store.
 */
export type GitHubReaderMode = 'off' | 'shadow' | 'serve';

export interface NormalizedGitHubReaderConfig {
  mode: GitHubReaderMode;
  /** Essential callers wait behind a burst-limit pause (phase 6; nothing reads it yet). */
  essential: boolean;
  /** Whether per-caller hourly shares only warn (phase 5; nothing reads it yet). */
  budgets: 'warn' | 'enforce';
}

export const DEFAULT_NORMALIZED_GITHUB_READER: NormalizedGitHubReaderConfig = { mode: 'shadow', essential: false, budgets: 'warn' };

/** Fold one layer's `github_reader:` block. An unknown value keeps the current one: a typo must not stop the dashboard. */
export function normalizeGitHubReaderConfig(
  raw: YamlGitHubReaderConfig | null | undefined,
  current: NormalizedGitHubReaderConfig,
): NormalizedGitHubReaderConfig {
  if (raw === null || typeof raw !== 'object') return current;
  const { mode, essential, budgets } = raw;
  return {
    mode: mode === 'off' || mode === 'shadow' || mode === 'serve' ? mode : current.mode,
    essential: typeof essential === 'boolean' ? essential : current.essential,
    budgets: budgets === 'warn' || budgets === 'enforce' ? budgets : current.budgets,
  };
}
