/**
 * Antigravity (`agy`) credential resolution (PAN-5587 D4, D6; PAN-6434 D3).
 *
 * Overdeck runs `agy acp` with one of three methods:
 *   - `google-sign-in`: agy's own Google sign-in (`agy login`), ACP id `oauth-personal`.
 *     Runs on the operator's Google AI plan quota.
 *   - `gemini-api-key`: the Google API key from Overdeck Settings, billed per token.
 *   - `agent-platform`: Agent Platform project + location + Application Default Credentials.
 * The ACP host calls `resolveAntigravityCredential` for each launch; the settings picker and
 * `pan doctor` call `readAntigravityAuthStatus`, so all three apply the same rules.
 *
 * Resolution order (`models.providers.google.antigravity_auth`, PAN-6434 D3):
 *   - unset (automatic): `google-sign-in` when `agy login --status` exits 0; else
 *     `gemini-api-key` when `apiKeys.google` is a literal key; else `agent-platform`; else
 *     `AntigravityCredentialError(ANTIGRAVITY_AUTH_REQUIRED)`.
 *   - `google-sign-in` / `api-key` / `agent-platform`: only that method, never a fallback.
 *     `agy login --status` runs only for automatic and `google-sign-in`.
 *
 * Antigravity's terms permit wrapping the unmodified harness over ACP, so Overdeck keeps three rules:
 *   - R1: Overdeck never reads, copies or forwards agy's sign-in. Only agy uses it; Overdeck only
 *     runs `agy login --status` and reads its exit code.
 *   - R2: agy keeps its own agent loop over ACP; Overdeck never uses it as a raw model proxy.
 *   - R3: one operator's sign-in is never used for another person's agents, enforced at the
 *     machine-link work doors.
 *
 * Env `GEMINI_API_KEY` is deliberately never read: the dashboard process may have it
 * while every agent pane has it blanked. Credential values never appear in messages.
 */
import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { loadConfigNoMigration } from './config-yaml.js';
import type { AntigravityAuthSetting } from './config-yaml/schema.js';
import { resolveHarnessBinary } from './harness-binary.js';
import { getOverdeckHome } from './paths.js';

export type AntigravityAuthMethod = 'google-sign-in' | 'gemini-api-key' | 'agent-platform';
/** The ACP auth methods Overdeck selects for agy, in automatic order (PAN-6434 D3). */
export const ANTIGRAVITY_AUTH_METHODS: readonly AntigravityAuthMethod[] = ['google-sign-in', 'gemini-api-key', 'agent-platform'];

export const ANTIGRAVITY_AUTH_REQUIRED =
  'Antigravity needs a Google sign-in, a Gemini API key or Agent Platform credentials. ' +
  'Sign in with Google in Settings → Google (or run agy login), set the Google API key in Settings → Google, ' +
  'or set GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION and run gcloud auth application-default login.';
export const ANTIGRAVITY_SIGN_IN_REQUIRED =
  'Antigravity is set to Google sign-in (models.providers.google.antigravity_auth: google-sign-in), ' +
  'but agy is not signed in. Sign in with Google in Settings → Google, or run agy login.';
export const ANTIGRAVITY_API_KEY_REQUIRED =
  'Antigravity is set to the Gemini API key (models.providers.google.antigravity_auth: api-key), ' +
  'but no Google API key is set. Put the key in Settings → Google.';
export const ANTIGRAVITY_AGENT_PLATFORM_REQUIRED =
  'Antigravity is set to Agent Platform (models.providers.google.antigravity_auth: agent-platform), ' +
  'but GOOGLE_CLOUD_PROJECT, GOOGLE_CLOUD_LOCATION or Application Default Credentials are missing.';

export class AntigravityCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AntigravityCredentialError';
  }
}

export interface AntigravityCredential {
  readonly method: AntigravityAuthMethod;
  /** Env vars for the agy child process only. */
  readonly env: Readonly<Record<string, string>>;
  readonly source: 'settings' | 'agent-platform' | 'google-sign-in';
}

export interface AntigravityAuthDeps {
  /** Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Default: `loadConfigNoMigration().config.apiKeys`. */
  readonly loadApiKeys?: () => Promise<Partial<Record<string, string | undefined>>>;
  /** Default `antigravityGeminiDir()`. */
  readonly geminiDir?: string;
  /** Default `os.homedir()`. */
  readonly home?: string;
  /** Default: `loadConfigNoMigration().config.antigravityAuth` (unset = automatic). */
  readonly loadSetting?: () => Promise<AntigravityAuthSetting | undefined>;
  /** Default: `checkAgySignIn({ binaryPath })`. */
  readonly checkSignIn?: () => Promise<boolean>;
  /** The agy binary the status check runs; default `resolveHarnessBinary('antigravity')`. */
  readonly binaryPath?: string;
}

/** The whole value is an unresolved `$NAME` / `${NAME}` reference (resolveEnvVar keeps it when the variable is unset). */
const UNRESOLVED_ENV_REFERENCE = /^\$\{?[A-Z_][A-Z0-9_]*\}?$/;

/** `<OVERDECK_HOME>/antigravity`: the isolated --gemini-dir (D6). */
export function antigravityGeminiDir(overdeckHome = getOverdeckHome()): string {
  return join(overdeckHome, 'antigravity');
}

async function defaultLoadApiKeys(): Promise<Partial<Record<string, string | undefined>>> {
  const { config } = await loadConfigNoMigration();
  return config.apiKeys;
}

async function defaultLoadSetting(): Promise<AntigravityAuthSetting | undefined> {
  const { config } = await loadConfigNoMigration();
  return config.antigravityAuth;
}

/** How long one `agy login --status` result is reused (PAN-6434 D6). */
export const AGY_SIGN_IN_TTL_MS = 60_000;
const AGY_STATUS_TIMEOUT_MS = 10_000;
const signInCache = new Map<string, { at: number; value: Promise<boolean> }>();

let agyCliTail: Promise<unknown> = Promise.resolve();
/** Runs fn after every earlier locked call settles: one agy CLI command at a time in this process (PAN-6468 D13). */
export function withAgyCliLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = agyCliTail.then(fn, fn);
  agyCliTail = run.catch(() => undefined);
  return run;
}

/** `agy <args>` inside the lock; never throws. code 1 on spawn error or timeout. */
export function runAgyCommand(binaryPath: string, args: readonly string[], timeoutMs: number): Promise<{ code: number; stdout: string }> {
  return withAgyCliLock(() => new Promise((resolve) => {
    execFile(binaryPath, [...args], { timeout: timeoutMs }, (error, stdout) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1;
      resolve({ code, stdout: String(stdout ?? '') });
    });
  }));
}

function runAgyLoginStatus(binaryPath: string): Promise<boolean> {
  // Exit code only: stdout names the account and is never parsed or stored (R1).
  return runAgyCommand(binaryPath, ['login', '--status'], AGY_STATUS_TIMEOUT_MS).then((result) => result.code === 0);
}

/**
 * Whether agy is signed in with Google: `true` only when `agy login --status` exits 0.
 * A missing binary, non-zero exit or timeout is `false`. Results are cached per binary
 * for `AGY_SIGN_IN_TTL_MS`; concurrent callers share one run. `fresh` re-runs it now.
 */
export async function checkAgySignIn(options: { binaryPath?: string; fresh?: boolean } = {}): Promise<boolean> {
  const binaryPath = options.binaryPath ?? await resolveHarnessBinary('antigravity');
  if (!binaryPath) return false;
  const cached = signInCache.get(binaryPath);
  if (!options.fresh && cached && Date.now() - cached.at < AGY_SIGN_IN_TTL_MS) return cached.value;
  const value = runAgyLoginStatus(binaryPath);
  signInCache.set(binaryPath, { at: Date.now(), value });
  return value;
}

/** Forget cached sign-in results (after `agy login` or `agy logout`). */
export function invalidateAgySignInCache(): void {
  signInCache.clear();
}

export function resetAgySignInCacheForTests(): void {
  signInCache.clear();
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

async function readGcpSettings(geminiDir: string): Promise<{ project?: string; location?: string }> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(geminiDir, 'antigravity-cli', 'settings.json'), 'utf8'));
    const gcp = parsed && typeof parsed === 'object' ? (parsed as { gcp?: unknown }).gcp : undefined;
    if (!gcp || typeof gcp !== 'object') return {};
    const { project, location } = gcp as { project?: unknown; location?: unknown };
    return { project: nonEmpty(project), location: nonEmpty(location) };
  } catch {
    // A missing or unparseable settings file simply contributes nothing.
    return {};
  }
}

async function adcFileExists(env: NodeJS.ProcessEnv, home: string): Promise<boolean> {
  const path = nonEmpty(env.GOOGLE_APPLICATION_CREDENTIALS)
    ?? join(home, '.config', 'gcloud', 'application_default_credentials.json');
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function fail(message: string): never {
  throw new AntigravityCredentialError(message);
}

/** The literal Overdeck settings key, `null` when unset; throws on an unresolved env reference. */
function apiKeyCredential(apiKeys: Partial<Record<string, string | undefined>>): AntigravityCredential | null {
  const key = nonEmpty(apiKeys.google);
  if (!key) return null;
  if (UNRESOLVED_ENV_REFERENCE.test(key)) {
    // The reference text is a variable name, not a secret.
    fail(`The Google API key in Overdeck config is an environment reference (${key}) that agent panes do not receive. Put the literal key in Settings → Google.`);
  }
  return { method: 'gemini-api-key', env: { GEMINI_API_KEY: key }, source: 'settings' };
}

async function agentPlatformCredential(env: NodeJS.ProcessEnv, deps: AntigravityAuthDeps): Promise<AntigravityCredential | null> {
  const envProject = nonEmpty(env.GOOGLE_CLOUD_PROJECT);
  const envLocation = nonEmpty(env.GOOGLE_CLOUD_LOCATION);
  const settings = envProject && envLocation ? {} : await readGcpSettings(deps.geminiDir ?? antigravityGeminiDir());
  const project = envProject ?? settings.project;
  const location = envLocation ?? settings.location;
  if (!project || !location || !await adcFileExists(env, deps.home ?? homedir())) return null;
  return {
    method: 'agent-platform',
    env: {
      ...(envProject ? { GOOGLE_CLOUD_PROJECT: envProject } : {}),
      ...(envLocation ? { GOOGLE_CLOUD_LOCATION: envLocation } : {}),
    },
    source: 'agent-platform',
  };
}

const SIGN_IN: AntigravityCredential = { method: 'google-sign-in', env: {}, source: 'google-sign-in' };

export async function resolveAntigravityCredential(deps: AntigravityAuthDeps = {}): Promise<AntigravityCredential> {
  const env = deps.env ?? process.env;
  const setting = await (deps.loadSetting ?? defaultLoadSetting)();
  const signedIn = (): Promise<boolean> => (deps.checkSignIn ?? (() => checkAgySignIn({ binaryPath: deps.binaryPath })))();
  const apiKeys = (): Promise<Partial<Record<string, string | undefined>>> => (deps.loadApiKeys ?? defaultLoadApiKeys)();

  // An explicit setting is honored loudly: no fallback to another method (D3).
  if (setting === 'google-sign-in') return (await signedIn()) ? SIGN_IN : fail(ANTIGRAVITY_SIGN_IN_REQUIRED);
  if (setting === 'api-key') return apiKeyCredential(await apiKeys()) ?? fail(ANTIGRAVITY_API_KEY_REQUIRED);
  if (setting === 'agent-platform') return (await agentPlatformCredential(env, deps)) ?? fail(ANTIGRAVITY_AGENT_PLATFORM_REQUIRED);

  if (await signedIn()) return SIGN_IN;
  return apiKeyCredential(await apiKeys()) ?? (await agentPlatformCredential(env, deps)) ?? fail(ANTIGRAVITY_AUTH_REQUIRED);
}

export async function readAntigravityAuthStatus(
  deps: AntigravityAuthDeps = {},
): Promise<{ ready: boolean; method: AntigravityAuthMethod | null }> {
  try {
    const credential = await resolveAntigravityCredential(deps);
    return { ready: true, method: credential.method };
  } catch (error) {
    if (error instanceof AntigravityCredentialError) return { ready: false, method: null };
    throw error;
  }
}
