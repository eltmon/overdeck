/**
 * Turns an embedding provider failure into a plain-words description
 * (PAN-6730). Pure and synchronous: no I/O, no Effect. These strings are
 * part of the documented CLI output (`pan conversations search --semantic`)
 * — changing them is a user-facing change.
 */

import { OLLAMA_SETTINGS_PATH } from '../../ollama.js';
import type { EmbeddingProviderName } from './providers.js';
import type { EmbedHttpError } from './providers.js';

export type EmbeddingFailureKind =
  | 'missing-key'
  | 'config'
  | 'unreachable'
  | 'expired-key'
  | 'rejected-key'
  | 'quota'
  | 'rate-limited'
  | 'bad-response'
  | 'provider-error';

export interface EmbeddingFailureDescription {
  readonly kind: EmbeddingFailureKind;
  readonly provider: EmbeddingProviderName;
  /** Lowercase clause, no final period. */
  readonly reason: string;
  /** Lowercase imperative clause, no final period. */
  readonly fix: string;
}

const PROVIDER_NAME: Record<EmbeddingProviderName, string> = {
  openai: 'OpenAI',
  voyage: 'Voyage AI',
  ollama: 'Ollama',
};

function keyFix(provider: EmbeddingProviderName): string {
  switch (provider) {
    case 'openai':
      return 'replace it in Settings → Providers → OpenAI';
    case 'voyage':
      return 'replace VOYAGE_API_KEY or api_keys.voyage in ~/.overdeck/config.yaml';
    case 'ollama':
      return "check the Ollama server's authentication settings";
  }
}

function quotaFix(provider: EmbeddingProviderName): string {
  return provider === 'openai'
    ? 'add credits at https://platform.openai.com/settings/organization/billing'
    : "check the account's billing";
}

interface TaggedLike {
  readonly _tag: string;
}

function isTagged(value: unknown, tag: string): value is TaggedLike {
  return typeof value === 'object' && value !== null && '_tag' in value && (value as TaggedLike)._tag === tag;
}

/**
 * Describes an `EmbedHttpError` or `ConfigError` for a provider in plain
 * words, or `null` for any other error. See the PAN-6730 decision table.
 *
 * `settingsUrl`, when given, is inserted after "Settings → Providers →
 * OpenAI" in an OpenAI key fix (PAN-6733) — the CLI layer resolves it
 * (`providerKeySettingsUrl`, `@overdeck/contracts`); this module stays pure
 * and never reads the dashboard URL itself.
 */
export function describeEmbeddingFailure(
  error: unknown,
  provider: EmbeddingProviderName,
  settingsUrl?: string,
): EmbeddingFailureDescription | null {
  const description = describeEmbeddingFailureUnlinked(error, provider);
  if (!description || !settingsUrl) return description;
  const fix = description.fix.replace('Settings → Providers → OpenAI', `Settings → Providers → OpenAI (${settingsUrl})`);
  return fix === description.fix ? description : { ...description, fix };
}

function describeEmbeddingFailureUnlinked(
  error: unknown,
  provider: EmbeddingProviderName,
): EmbeddingFailureDescription | null {
  const name = PROVIDER_NAME[provider];

  if (isTagged(error, 'ConfigError')) {
    switch (provider) {
      case 'openai':
        return {
          kind: 'missing-key',
          provider,
          reason: 'no OpenAI API key is configured',
          fix: 'add one in Settings → Providers → OpenAI or set OPENAI_API_KEY',
        };
      case 'voyage':
        return {
          kind: 'missing-key',
          provider,
          reason: 'no Voyage AI API key is configured',
          fix: 'set VOYAGE_API_KEY or api_keys.voyage in ~/.overdeck/config.yaml',
        };
      case 'ollama':
        return {
          kind: 'config',
          provider,
          reason: 'the Ollama address must be on localhost',
          fix: 'set OLLAMA_BASE_URL to a localhost address',
        };
    }
  }

  if (!isTagged(error, 'EmbedHttpError')) return null;
  const httpError = error as unknown as EmbedHttpError;
  const { status, providerCode, providerMessage, message } = httpError;

  if (status === 0) {
    return provider === 'ollama'
      ? { kind: 'unreachable', provider, reason: 'could not reach Ollama', fix: `start it in ${OLLAMA_SETTINGS_PATH}` }
      : {
          kind: 'unreachable',
          provider,
          reason: `could not reach the ${name} API`,
          fix: 'check the network connection and try again',
        };
  }

  if (providerCode === 'expired_secret_key' || (status === 401 && /expired/i.test(providerMessage ?? message))) {
    return { kind: 'expired-key', provider, reason: `the ${name} API key has expired`, fix: keyFix(provider) };
  }

  if (status === 401 || status === 403 || providerCode === 'invalid_api_key') {
    return {
      kind: 'rejected-key',
      provider,
      reason: `the ${name} API rejected the API key (HTTP ${status})`,
      fix: keyFix(provider),
    };
  }

  if (providerCode === 'insufficient_quota' || status === 402) {
    return {
      kind: 'quota',
      provider,
      reason: `the ${name} account has no credits or quota left`,
      fix: quotaFix(provider),
    };
  }

  if (status === 429) {
    return {
      kind: 'rate-limited',
      provider,
      reason: `the ${name} API is rate-limiting requests`,
      fix: 'wait a minute and try again',
    };
  }

  if (status >= 200 && status < 300) {
    return {
      kind: 'bad-response',
      provider,
      reason: `the ${name} API returned a response Overdeck could not read`,
      fix: 'try again later',
    };
  }

  const detail = providerMessage ? `: ${providerMessage.slice(0, 160)}` : '';
  return {
    kind: 'provider-error',
    provider,
    reason: `the ${name} API returned HTTP ${status}${detail}`,
    fix: 'try again later',
  };
}
