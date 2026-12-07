/**
 * Managed policy (PAN-6042 D-12, t3code T3-47).
 *
 * An administrator can drop one JSON file on a machine to set, and optionally
 * lock, settings for every user of that machine:
 *
 *   Linux    /etc/overdeck/policy.json
 *   macOS    /Library/Application Support/Overdeck/policy.json
 *   Windows  %ProgramData%\Overdeck\policy.json
 *
 *   {
 *     "schemaVersion": 1,
 *     "organization": "Acme IT",
 *     "supportUrl": "https://it.acme.example/browser",
 *     "settings": {
 *       "browser.agentAccess":   { "value": false, "locked": true },
 *       "browser.cookieImport":  { "value": false, "locked": false },
 *       "browser.extensions":    { "value": false, "locked": true },
 *       "browser.previewTunnel": { "value": true,  "locked": false }
 *     }
 *   }
 *
 * `locked: false` sets a default the operator's config overrides; `locked:
 * true` wins over config. P6 enforces `browser.agentAccess`; P9 and P14 read
 * `browser.cookieImport` and `browser.previewTunnel` from here; P12 reads
 * `browser.extensions`.
 *
 * No file means no policy (`null`). A file that cannot be read or does not
 * match the schema exactly — unknown keys included — is `{ invalid }`, and
 * callers fail closed. The answer is cached for 30 s, so an edit takes effect
 * within 30 s and a busy route does not read the file on every request.
 */
import { readFile as fsReadFile } from 'node:fs/promises';
import path from 'node:path';

export const MANAGED_POLICY_SETTING_KEYS = [
  'browser.agentAccess',
  'browser.cookieImport',
  'browser.extensions',
  'browser.previewTunnel',
] as const;
export type ManagedPolicySettingKey = (typeof MANAGED_POLICY_SETTING_KEYS)[number];

export interface ManagedPolicySetting {
  readonly value: boolean;
  readonly locked: boolean;
}

export interface ManagedPolicy {
  readonly path: string;
  readonly organization: string;
  readonly supportUrl: string | null;
  readonly settings: Readonly<Partial<Record<ManagedPolicySettingKey, ManagedPolicySetting>>>;
}

export interface InvalidManagedPolicy {
  readonly path: string;
  /** Why the file is unusable, e.g. `unknown key "settings.browser.foo"`. */
  readonly invalid: string;
}

/** `null` when no policy file exists. */
export type ManagedPolicyResult = ManagedPolicy | InvalidManagedPolicy | null;

export const MANAGED_POLICY_CACHE_MS = 30_000;

export interface ManagedPolicyDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly readFile?: (file: string) => Promise<string>;
}

/** Where the policy file lives on this platform. */
export function managedPolicyPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === 'darwin') return '/Library/Application Support/Overdeck/policy.json';
  if (platform === 'win32') {
    return path.win32.join(env.ProgramData || 'C:\\ProgramData', 'Overdeck', 'policy.json');
  }
  return '/etc/overdeck/policy.json';
}

export function isInvalidManagedPolicy(result: ManagedPolicyResult): result is InvalidManagedPolicy {
  return result !== null && 'invalid' in result;
}

const TOP_LEVEL_KEYS = new Set(['schemaVersion', 'organization', 'supportUrl', 'settings']);
const SETTING_KEYS = new Set<string>(MANAGED_POLICY_SETTING_KEYS);
const SETTING_FIELDS = new Set(['value', 'locked']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate policy text. Returns the policy, or the first reason it is invalid. */
export function parseManagedPolicy(text: string, file: string): ManagedPolicy | InvalidManagedPolicy {
  const invalid = (reason: string): InvalidManagedPolicy => ({ path: file, invalid: reason });
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return invalid(`not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!isPlainObject(data)) return invalid('the top level must be a JSON object');
  for (const key of Object.keys(data)) {
    if (!TOP_LEVEL_KEYS.has(key)) return invalid(`unknown key "${key}"`);
  }
  if (data.schemaVersion !== 1) return invalid('schemaVersion must be 1');
  if (typeof data.organization !== 'string' || data.organization.trim() === '') {
    return invalid('organization must be a non-empty string');
  }
  if (data.supportUrl !== undefined && !isHttpUrl(data.supportUrl)) {
    return invalid('supportUrl must be an http(s) URL');
  }
  if (!isPlainObject(data.settings)) return invalid('settings must be an object');
  const settings: Partial<Record<ManagedPolicySettingKey, ManagedPolicySetting>> = {};
  for (const [key, entry] of Object.entries(data.settings)) {
    if (!SETTING_KEYS.has(key)) return invalid(`unknown key "settings.${key}"`);
    if (!isPlainObject(entry)) return invalid(`settings.${key} must be an object`);
    for (const field of Object.keys(entry)) {
      if (!SETTING_FIELDS.has(field)) return invalid(`unknown key "settings.${key}.${field}"`);
    }
    if (typeof entry.value !== 'boolean') return invalid(`settings.${key}.value must be true or false`);
    if (typeof entry.locked !== 'boolean') return invalid(`settings.${key}.locked must be true or false`);
    settings[key as ManagedPolicySettingKey] = { value: entry.value, locked: entry.locked };
  }
  return {
    path: file,
    organization: data.organization.trim(),
    supportUrl: typeof data.supportUrl === 'string' ? data.supportUrl : null,
    settings,
  };
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

async function loadManagedPolicy(
  file: string,
  readFile: (file: string) => Promise<string>,
): Promise<ManagedPolicyResult> {
  let text: string;
  try {
    text = await readFile(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    return { path: file, invalid: `cannot read the file (${code ?? (error instanceof Error ? error.message : String(error))})` };
  }
  return parseManagedPolicy(text, file);
}

const cache = new Map<string, { readonly at: number; readonly result: Promise<ManagedPolicyResult> }>();

/**
 * Read the machine's managed policy, cached for 30 s per path. Concurrent
 * callers share one read.
 */
export function readManagedPolicy(deps: ManagedPolicyDeps = {}): Promise<ManagedPolicyResult> {
  const file = managedPolicyPath(deps.platform, deps.env);
  const now = Date.now();
  const hit = cache.get(file);
  if (hit && now - hit.at < MANAGED_POLICY_CACHE_MS) return hit.result;
  const result = loadManagedPolicy(file, deps.readFile ?? ((target) => fsReadFile(target, 'utf8')));
  cache.set(file, { at: now, result });
  return result;
}

/** Forget cached reads, so the next read goes to disk. */
export function clearManagedPolicyCache(): void {
  cache.clear();
}
