// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/shared/browser/guest-lifecycle/browser-memory-saver.ts @ fff4828f226
// Adapted (PAN-6037): the policy comes from `browser.memory_saver` in ~/.overdeck/config.yaml
// instead of Orca's persisted Electron settings.
export const DEFAULT_BROWSER_MEMORY_SAVER_HOURS = 4
export const MIN_BROWSER_MEMORY_SAVER_HOURS = 1
export const MAX_BROWSER_MEMORY_SAVER_HOURS = 168

export type BrowserMemorySaverGlobalSettings = {
  /** `browser.memory_saver.enabled`; only an explicit false turns Memory Saver off. */
  enabled?: boolean
  /** `browser.memory_saver.idle_hours`: awake hours a hidden page goes unviewed before it is freed. */
  idleHours?: number
}

export type BrowserMemorySaverPolicy = { enabled: boolean; idleMs: number }

/** Whole hours in range; missing or malformed values fall back to the default. */
export function getEffectiveBrowserMemorySaverHours(hours: unknown): number {
  if (typeof hours !== 'number' || !Number.isFinite(hours)) {
    return DEFAULT_BROWSER_MEMORY_SAVER_HOURS
  }
  return Math.min(
    MAX_BROWSER_MEMORY_SAVER_HOURS,
    Math.max(MIN_BROWSER_MEMORY_SAVER_HOURS, Math.round(hours))
  )
}

export function readBrowserMemorySaverPolicy(
  settings: BrowserMemorySaverGlobalSettings | null | undefined
): BrowserMemorySaverPolicy {
  return {
    enabled: settings?.enabled !== false,
    idleMs: getEffectiveBrowserMemorySaverHours(settings?.idleHours) * 60 * 60_000
  }
}
