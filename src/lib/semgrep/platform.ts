/**
 * Semgrep Platform configuration owns its credential instead of extending the generic
 * provider API-key schema. The loader reads one config.yaml snapshot so tier and token
 * cannot come from different file versions, and callers never expose the token through
 * `/api/settings`.
 */
import { readFile } from 'node:fs/promises';
import { isEnvReference } from '@overdeck/contracts';
import { parseDocument, type Document } from 'yaml';

import { getGlobalConfigPath } from '../config-yaml/load.js';
import { configLoadErrorSummary } from '../config-yaml/load-error-summary.js';
import {
  DEFAULT_NORMALIZED_SECURITY,
  normalizeSecurityConfig,
  type NormalizedSemgrepConfig,
  type YamlSecurityConfig,
} from '../config-yaml/semgrep.js';

export const DEFAULT_SEMGREP_APP_URL = 'https://semgrep.dev';

export type SemgrepTokenSource = 'config' | 'environment' | 'none';

export interface ResolvedSemgrepToken {
  token: string | undefined;
  tokenSource: SemgrepTokenSource;
  tokenConfigured: boolean;
}

export interface SemgrepPlatformContext extends ResolvedSemgrepToken {
  semgrep: NormalizedSemgrepConfig;
  appUrl: string;
}

export interface SemgrepPlatformDeps {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  readFile?: (path: string, encoding: 'utf8') => Promise<string>;
}

function envReferenceName(reference: string): string {
  return reference.startsWith('${') ? reference.slice(2, -1) : reference.slice(1);
}

/** Resolve a file-owned Semgrep token first; only an absent/empty key permits fallback. */
export function resolveSemgrepToken(rawToken: unknown, env: NodeJS.ProcessEnv = process.env): ResolvedSemgrepToken {
  if (rawToken !== undefined && rawToken !== null && typeof rawToken !== 'string') {
    throw new Error('config.yaml: api_keys.semgrep must be a string or environment reference');
  }

  if (typeof rawToken === 'string' && rawToken.length > 0) {
    const token = isEnvReference(rawToken) ? env[envReferenceName(rawToken)] : rawToken;
    return token
      ? { token, tokenSource: 'config', tokenConfigured: true }
      : { token: undefined, tokenSource: 'none', tokenConfigured: false };
  }

  const fallback = env.SEMGREP_APP_TOKEN;
  return fallback
    ? { token: fallback, tokenSource: 'environment', tokenConfigured: true }
    : { token: undefined, tokenSource: 'none', tokenConfigured: false };
}

/** Match the Semgrep CLI's application URL precedence. */
export function resolveSemgrepAppUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env.SEMGREP_APP_URL || env.SEMGREP_URL || DEFAULT_SEMGREP_APP_URL;
}

function configRoot(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

/** Build the safe Platform context from an already parsed config document. */
export function semgrepPlatformContextFromDocument(
  doc: Document,
  env: NodeJS.ProcessEnv = process.env,
): SemgrepPlatformContext {
  if (doc.errors.length > 0) {
    throw new Error(`~/.overdeck/config.yaml has a YAML syntax error: ${configLoadErrorSummary(doc.errors[0])}`);
  }

  const root = configRoot(doc.toJS());
  const apiKeys = configRoot(root.api_keys);
  const semgrep = normalizeSecurityConfig(
    root.security as YamlSecurityConfig,
    DEFAULT_NORMALIZED_SECURITY,
  ).semgrep;

  return {
    semgrep: { ...semgrep, configs: [...semgrep.configs] },
    ...resolveSemgrepToken(apiKeys.semgrep, env),
    appUrl: resolveSemgrepAppUrl(env),
  };
}

/** Read global config.yaml once and return the Semgrep-only Platform context. */
export async function loadSemgrepPlatformContext(
  deps: SemgrepPlatformDeps = {},
): Promise<SemgrepPlatformContext> {
  const load = deps.readFile ?? readFile;
  let text: string;
  try {
    text = await load(deps.configPath ?? getGlobalConfigPath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    text = '';
  }
  return semgrepPlatformContextFromDocument(parseDocument(text), deps.env ?? process.env);
}
