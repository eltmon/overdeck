/**
 * Semgrep settings read/write door (PAN-4594): a path-scoped write door for config.yaml's
 * `security.semgrep` block, mirroring `src/lib/jev/settings.ts` — only the named
 * `security.semgrep.*` paths are edited with `setIn`, so comments and every other node in
 * the file keep their text untouched.
 */
import { chmod, readFile } from 'node:fs/promises';
import { isMap, parseDocument, type Document } from 'yaml';
import { clearConfigCache, getGlobalConfigPath } from '../config-yaml/load.js';
import {
  DEFAULT_NORMALIZED_SECURITY,
  normalizeSecurityConfig,
  type NormalizedSemgrepConfig,
  type YamlSecurityConfig,
} from '../config-yaml/semgrep.js';
import { writeFileAtomic } from '../model-presets/state.js';
import { runSettingsWriteSerialized } from '../settings-api.js';
import { SEMGREP_VERSION } from './install.js';
import { resolveSemgrepToken, type SemgrepTokenSource } from './platform.js';
import { configLoadErrorSummary } from '../config-yaml/load-error-summary.js';

export const SEMGREP_SETTINGS_KEYS = ['enabled', 'mcp', 'edit_hook', 'tier', 'gate', 'severity', 'configs', 'timeout_seconds'] as const;
export type SemgrepSettingsKey = (typeof SEMGREP_SETTINGS_KEYS)[number];
export type SemgrepSettingsPatch = Partial<Pick<NormalizedSemgrepConfig, SemgrepSettingsKey>> & { token?: string | null };

export interface SemgrepSettingsView extends NormalizedSemgrepConfig {
  /** SEMGREP_VERSION from src/lib/semgrep/install.ts. */
  pinnedVersion: string;
  tokenConfigured: boolean;
  tokenSource: SemgrepTokenSource;
}

export interface SemgrepSettingsDeps {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
}

export class SemgrepSettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SemgrepSettingsValidationError';
  }
}

function resolveConfigPath(deps: SemgrepSettingsDeps | undefined): string {
  return deps?.configPath ?? getGlobalConfigPath();
}

async function readConfigDocument(path: string): Promise<Document> {
  try {
    return parseDocument(await readFile(path, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return parseDocument('');
    throw err;
  }
}

/** Reads the `security.semgrep:` block out of a parsed config.yaml document. */
function viewFromDocument(doc: Document, env: NodeJS.ProcessEnv): SemgrepSettingsView {
  if (doc.errors.length > 0) {
    throw new SemgrepSettingsValidationError(`~/.overdeck/config.yaml has a YAML syntax error: ${configLoadErrorSummary(doc.errors[0])}`); // PAN-5720
  }
  const root = doc.toJS() as { security?: unknown; api_keys?: unknown } | null;
  const raw = root?.security;
  let semgrep: NormalizedSemgrepConfig;
  try {
    semgrep = normalizeSecurityConfig(raw as YamlSecurityConfig, DEFAULT_NORMALIZED_SECURITY).semgrep;
  } catch (err) {
    throw new SemgrepSettingsValidationError(err instanceof Error ? err.message : String(err));
  }
  const apiKeys = typeof root?.api_keys === 'object' && root.api_keys !== null && !Array.isArray(root.api_keys)
    ? root.api_keys as { semgrep?: unknown }
    : {};
  try {
    const { tokenConfigured, tokenSource } = resolveSemgrepToken(apiKeys.semgrep, env);
    return { ...semgrep, configs: [...semgrep.configs], pinnedVersion: SEMGREP_VERSION, tokenConfigured, tokenSource };
  } catch (err) {
    throw new SemgrepSettingsValidationError(err instanceof Error ? err.message : String(err));
  }
}

/** Reads the current Semgrep settings for the Security section. A missing config.yaml reads as defaults. */
export async function readSemgrepSettings(deps?: SemgrepSettingsDeps): Promise<SemgrepSettingsView> {
  const doc = await readConfigDocument(resolveConfigPath(deps));
  return viewFromDocument(doc, deps?.env ?? process.env);
}

function ensureMap(doc: Document, path: readonly string[]): void {
  if (!isMap(doc.getIn(path))) doc.setIn(path, doc.createNode({}));
}

/**
 * Validates and writes a settings-form patch to config.yaml's `security.semgrep` block. Runs
 * inside `runSettingsWriteSerialized` so a concurrent writer can't interleave, and re-reads the
 * file so the edit lands on the latest text rather than a stale in-memory copy. Throws
 * `SemgrepSettingsValidationError` without writing when validation fails.
 */
export function saveSemgrepSettings(input: unknown, deps?: SemgrepSettingsDeps): Promise<SemgrepSettingsView> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new SemgrepSettingsValidationError('body must be an object of security.semgrep keys');
  }
  const patch = input as Record<string, unknown>;
  const patchKeys = Object.keys(patch);
  for (const key of patchKeys) {
    if (key !== 'token' && !(SEMGREP_SETTINGS_KEYS as readonly string[]).includes(key)) {
      throw new SemgrepSettingsValidationError(`unknown key security.semgrep.${key}`);
    }
  }
  if (patchKeys.length === 0) {
    throw new SemgrepSettingsValidationError('nothing to save');
  }
  const hasToken = Object.prototype.hasOwnProperty.call(patch, 'token');
  if (hasToken && patch.token !== null && (typeof patch.token !== 'string' || !/^[0-9a-f]{64}$/.test(patch.token))) {
    throw new SemgrepSettingsValidationError('token must be exactly 64 lower-case hexadecimal characters or null');
  }
  const settingsKeys = patchKeys.filter((key): key is SemgrepSettingsKey => key !== 'token') as SemgrepSettingsKey[];

  const path = resolveConfigPath(deps);
  return runSettingsWriteSerialized(async () => {
    const doc = await readConfigDocument(path);
    if (doc.errors.length > 0) {
      throw new SemgrepSettingsValidationError(
        `~/.overdeck/config.yaml has a YAML syntax error: ${configLoadErrorSummary(doc.errors[0])}`, // PAN-5720
      );
    }

    const rawCurrent = (doc.toJS() as { security?: { semgrep?: unknown } } | null)?.security?.semgrep;
    const current = typeof rawCurrent === 'object' && rawCurrent !== null && !Array.isArray(rawCurrent) ? rawCurrent : {};
    const settingsPatch = Object.fromEntries(settingsKeys.map((key) => [key, patch[key]]));
    const candidate = { ...current, ...settingsPatch };

    let normalized: NormalizedSemgrepConfig;
    try {
      normalized = normalizeSecurityConfig({ semgrep: candidate } as YamlSecurityConfig, DEFAULT_NORMALIZED_SECURITY).semgrep;
    } catch (err) {
      throw new SemgrepSettingsValidationError(err instanceof Error ? err.message : String(err));
    }

    if (settingsKeys.length > 0) ensureMap(doc, ['security']);
    if (settingsKeys.length > 0) ensureMap(doc, ['security', 'semgrep']);
    for (const key of settingsKeys) {
      const value = key === 'configs' ? doc.createNode(normalized.configs) : patch[key];
      doc.setIn(['security', 'semgrep', key], value);
    }
    if (hasToken && typeof patch.token === 'string') {
      ensureMap(doc, ['api_keys']);
      doc.setIn(['api_keys', 'semgrep'], patch.token);
    } else if (hasToken && isMap(doc.getIn(['api_keys']))) {
      doc.deleteIn(['api_keys', 'semgrep']);
    }

    // writeFileAtomic intentionally preserves an existing mode. Tighten it first so
    // an existing config never carries a newly written Platform token as 0644.
    await chmod(path, 0o600).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
    await writeFileAtomic(path, doc.toString({ lineWidth: 120 }), 0o600);
    clearConfigCache();
    return viewFromDocument(doc, deps?.env ?? process.env);
  });
}
