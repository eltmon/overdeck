/**
 * Display-currency settings read from `${OVERDECK_HOME}/config.yaml` (PAN-6010).
 *
 *   display:
 *     currency: eur   # default USD
 *     locale: de-DE    # default '' (automatic: browser/runtime locale)
 *
 * Modeled on `../remote-access/config.ts`: a sync read, cached until a
 * Settings save calls `invalidateDisplayConfig()`. Validation of the
 * currency/locale values happens in `settings-api-display.ts` and
 * `resolveDisplayCurrency()`; this reader only maps absent or non-string
 * values to `null`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';

import { getOverdeckHome } from '../paths.js';

export interface YamlDisplayConfig {
  currency?: string;
  locale?: string;
}

export interface DisplayConfig {
  currency: string | null;
  locale: string | null;
}

let cached: DisplayConfig | undefined;

function toField(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

export function readDisplayConfig(): DisplayConfig {
  if (cached) return cached;
  let currency: string | null = null;
  let locale: string | null = null;
  try {
    const parsed = yaml.load(readFileSync(join(getOverdeckHome(), 'config.yaml'), 'utf8')) as
      | { display?: YamlDisplayConfig }
      | null
      | undefined;
    currency = toField(parsed?.display?.currency);
    locale = toField(parsed?.display?.locale);
  } catch {
    // Missing or unreadable config.yaml keeps the defaults (both null).
  }
  cached = { currency, locale };
  return cached;
}

/** Forget the cached YAML so the next read re-parses it. A Settings save calls this. */
export function invalidateDisplayConfig(): void {
  cached = undefined;
}
