/**
 * plan-usage/config-keys.ts — provider keys Overdeck already holds in `config.yaml` (PAN-6055, D-2).
 *
 * The z.ai, MiniMax and Kimi collectors fall back to `api_keys.<provider>`
 * when the usage credential store has no key. They are read here, read-only:
 * plan usage never writes `api_keys`. A whole `$VAR` reference that the
 * environment did not resolve counts as absent.
 */

import { isEnvReference } from '@overdeck/contracts';

import { loadConfigSync } from '../config-yaml/load.js';

export function configApiKey(provider: 'kimi' | 'zai' | 'minimax'): string | null {
  const value = loadConfigSync().config.apiKeys?.[provider];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' || isEnvReference(trimmed) ? null : trimmed;
}
