/**
 * cliproxy.ts
 *
 * Local CLIProxyAPI sidecar lifecycle. CLIProxyAPI (router-for-me/CLIProxyAPI)
 * exposes an Anthropic-compatible `/v1/messages` endpoint backed by the
 * OpenAI Responses WebSocket transport using ChatGPT subscription OAuth tokens.
 *
 * Overdeck runs cliproxy as a background sidecar so Claude Code can drive
 * GPT models (via ANTHROPIC_BASE_URL) without needing an OpenAI API key.
 *
 * Responsibilities:
 *   - Download + install the pinned cliproxy binary from GitHub releases
 *   - Maintain `~/.overdeck/cliproxy/config.yaml` + auth-dir
 *   - Bridge `~/.codex/auth.json` into cliproxy's codex credential format
 *   - Start / stop / supervise the process via a pidfile
 *
 * Config (PAN-5282): `config.yaml` uses the CLIProxy v8 layout
 * (`config-version: 8`), built as an object by `cliproxy-config.ts` and written
 * by `cliproxy-config-files.ts`. The operator's `config.extra.yaml` is parsed as
 * YAML, its legacy v7 keys are converted to v8 paths, and it is deep-merged over
 * the generated config (extra wins). The generated config turns on session
 * affinity (1h TTL) and the localhost-only management API, whose plaintext key
 * lives in `~/.overdeck/cliproxy/management-key` (mode 0600, read by
 * `readManagementKey()`). Every Codex-aliased model name is excluded from Claude
 * accounts (`oauth.excluded-models.claude`). CLIProxy hot-reloads `config.yaml`,
 * and an older v7 proxy cannot read the v8 layout, so the v8 config is written
 * only once the installed binary is the pin: `startCliproxy` installs first,
 * then stops a stale running proxy, then writes and spawns.
 *
 * Client key (PAN-6255): agents and memory extraction authenticate with a
 * random per-install key in `~/.overdeck/cliproxy/client-key` (mode 0600),
 * which only the config write creates and lists in `access.api-keys`.
 * `ensureCliproxyClientKey()` returns it once `config.yaml` accepts it; it
 * never starts or restarts the proxy. The retired shared key that every
 * install used before is never accepted.
 *
 * On Windows and in a trial (PAN-8467) CLIProxy is loaded only when a model needs it (PAN-8131): while it is not installed
 * (`cliproxyWaitsForModel`), a start does nothing, and `ensureCliproxyForModel` gets it in the launch of
 * a model that uses the ChatGPT sign-in. An installed one is supervised as on Linux and macOS.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'fs';
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import { spawn, execSync, exec, type ChildProcess } from 'child_process';
import { promisify } from 'util';
import { randomBytes } from 'crypto';
import net from 'net';
import { Data } from 'effect';
import { fetchPinned } from './managed-tools/download.js';
import { MANAGED_TOOLS, managedToolAsset, type ManagedToolAsset } from './managed-tools/pins.js';
import { OVERDECK_HOME, BIN_DIR } from './paths.js';
import { planCliproxyStart } from './cliproxy-config.js';
import {
  configAcceptsClientKey,
  EmptyClientKeyError,
  readClientKeyFile,
  readManagementKeyFile,
  writeCliproxyConfig,
} from './cliproxy-config-files.js';
import { CLIPROXY_HOST, CLIPROXY_PORT, CLIPROXY_BASE_URL } from './cliproxy-endpoint.js';
import { isTrialProcess } from './trial/identity.js';

const execAsync = promisify(exec);

/** A cliproxy sidecar lifecycle operation (install/start/stop/probe) failed. */
export class CliproxyError extends Data.TaggedError('CliproxyError')<{
  readonly operation: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export { CLIPROXY_PORT, CLIPROXY_BASE_URL } from './cliproxy-endpoint.js';

// v7.2.113 (PAN-1862 cache follow-up): derives the Codex prompt_cache_key
// deterministically from the X-Claude-Code-Session-Id request header instead of
// v7.1.39's random uuid memoized per (model, metadata.user_id) with a 1h
// absolute expiry. The old scheme sharded the OpenAI prompt cache per Claude
// session (user_id embeds the session uuid), rotated keys mid-session every
// hour, and cold-started all caching on proxy restart.
// v7.3.16: current upstream release; keeps the version banner, the codex
// oauth-model-alias remapping, and the management API Overdeck relies on, and
// meets the Management Center web UI's minimum supported version (7.2.147).
// PAN-4363: verified 2026-09-29 to serve gpt-6-sol and gpt-6-luna under
// ChatGPT sign-in (no client-version 400).
// PAN-4422: verified 2026-09-29 to serve gpt-6.1-sol (GET /v1/models lists it;
// POST /v1/messages returned a completion) under ChatGPT sign-in.
// PAN-4633: probed 2026-10-26, did NOT serve gpt-6.1-terra (absent from
// GET /v1/models; POST /v1/messages answered "unknown provider for model
// gpt-6.1-terra").
// PAN-4634: re-probed 2026-11-11 with no binary or config change; the same
// 7.3.16 build lists and serves gpt-6.1-terra (POST /v1/messages and a
// claude --print tool round trip succeeded). CLIProxy refreshes its model
// catalog every 3h from router-for-me/models models.json, which added Terra
// on 2026-10-26 after the PAN-4633 probe, so no pin bump was needed.
// v8.0.71 (PAN-5282): v8 config layout (config-version: 8). Probed 2026-11-14 on
// a throwaway instance: --version banner unchanged, /v0/management unchanged,
// oauth.excluded-models.claude hides Codex-aliased names from a Claude account,
// and startup rewrites only management.secret-key (plaintext -> bcrypt hash).
// Re-probed 2026-11-14 with Overdeck's generated config (port 18317, fake
// auth files): auth-files 200 with both files, "1 Gemini API keys" at startup,
// Claude list free of the nine Codex aliases (8 of them reappear when
// oauth.excluded-models.claude is removed), second write skipped (wrote: false).
// PAN-5522: probed 2026-11-18 on 8.0.71 under ChatGPT sign-in; GET /v1/models
// lists gpt-6.2-astra and gpt-6.2-sol and POST /v1/messages returned a
// completion for each.
const CLIPROXY_RELEASE_VERSION = `v${MANAGED_TOOLS.cliproxy.version}`;

function getCliproxyDir(): string {
  return join(OVERDECK_HOME, 'cliproxy');
}

export function getCliproxyBinary(platform: NodeJS.Platform = process.platform): string {
  return join(BIN_DIR, platform === 'win32' ? 'cliproxy.exe' : 'cliproxy');
}

export function extractedBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'cli-proxy-api.exe' : 'cli-proxy-api';
}

export function getCliproxyConfigPath(): string {
  return join(getCliproxyDir(), 'config.yaml');
}

export function getCliproxyAuthDir(): string {
  return join(getCliproxyDir(), 'auth');
}

/** Whether an account of any provider is signed in through CLIProxy (PAN-8159). */
export async function hasCliproxyAccounts(): Promise<boolean> {
  try {
    return (await readdir(getCliproxyAuthDir())).some((name) => name.endsWith('.json'));
  } catch {
    return false;
  }
}

function getCliproxyManagementKeyPath(): string {
  return join(getCliproxyDir(), 'management-key');
}

/** The per-install CLIProxy client key file (PAN-6255), mode 0600. */
export function getCliproxyClientKeyPath(): string {
  return join(getCliproxyDir(), 'client-key');
}

/**
 * The plaintext CLIProxy management API key (`management.secret-key`), or null
 * before the first config write creates it. For management API clients
 * (PAN-5278); the API listens on localhost only.
 */
export async function readManagementKey(): Promise<string | null> {
  return readManagementKeyFile(getCliproxyManagementKeyPath());
}

function getCliproxyPidPath(): string {
  return join(getCliproxyDir(), 'cliproxy.pid');
}

export function getCliproxyLogPath(): string {
  return join(getCliproxyDir(), 'cliproxy.log');
}

function getCodexAuthPath(): string {
  return join(homedir(), '.codex', 'auth.json');
}

function getCliproxyCodexCredPath(): string {
  return join(getCliproxyAuthDir(), 'codex-primary.json');
}

function getCliproxyGeminiCredPath(): string {
  return join(getCliproxyAuthDir(), 'gemini-primary.json');
}

function ensureDirs(): void {
  for (const dir of [OVERDECK_HOME, BIN_DIR, getCliproxyDir(), getCliproxyAuthDir()]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
}

async function ensureDirsAsync(): Promise<void> {
  await Promise.all(
    [OVERDECK_HOME, BIN_DIR, getCliproxyDir(), getCliproxyAuthDir()].map((dir) =>
      mkdir(dir, { recursive: true }),
    ),
  );
}

interface CodexAuthFile {
  auth_mode?: unknown;
  last_refresh?: unknown;
  tokens?: {
    id_token?: unknown;
    access_token?: unknown;
    refresh_token?: unknown;
    account_id?: unknown;
  };
}

interface CliproxyCodexCredentials {
  access_token: string;
  id_token: string;
  refresh_token: string;
  account_id: string;
  last_refresh: string;
  email: string;
  type: 'codex';
  expired: string;
  disabled: boolean;
  priority?: number;
  weight?: number;
}

/** Operator-owned fields of codex-primary.json that a bridge rewrite keeps. */
interface KeptCodexFields {
  disabled?: boolean;
  priority?: number;
  weight?: number;
}

function keptCodexFields(raw: string | null): KeptCodexFields {
  if (raw === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const record = parsed as Record<string, unknown>;
  const kept: KeptCodexFields = {};
  if (typeof record.disabled === 'boolean') kept.disabled = record.disabled;
  if (Number.isInteger(record.priority)) kept.priority = record.priority as number;
  if (Number.isInteger(record.weight)) kept.weight = record.weight as number;
  return kept;
}

interface CliproxyGeminiCredentials {
  api_key: string;
  type: 'gemini';
  disabled: boolean;
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const decoded = Buffer.from(normalized + padding, 'base64').toString('utf8');
    return JSON.parse(decoded) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Read ~/.codex/auth.json and write cliproxy's credential file format into
 * ~/.overdeck/cliproxy/auth/codex-primary.json. The rewrite keeps the existing
 * file's `priority` and `weight` (integers) and `disabled` (boolean): the
 * reset-first routing controller and the operator own those fields, not the
 * bridge. Resolves true if the file was
 * written (including "already up-to-date"), false if the source was missing or
 * malformed or the write failed. Safe for the event loop.
 */
export async function bridgeCodexAuthToCliproxy(): Promise<boolean> {
  const codexPath = getCodexAuthPath();
  if (!existsSync(codexPath)) return false;

  let raw: string;
  try {
    raw = await readFile(codexPath, 'utf8');
  } catch {
    return false;
  }

  let parsed: CodexAuthFile;
  try {
    parsed = JSON.parse(raw) as CodexAuthFile;
  } catch {
    return false;
  }

  const accessToken = typeof parsed.tokens?.access_token === 'string' ? parsed.tokens.access_token : null;
  const idToken = typeof parsed.tokens?.id_token === 'string' ? parsed.tokens.id_token : null;
  const refreshToken = typeof parsed.tokens?.refresh_token === 'string' ? parsed.tokens.refresh_token : null;
  const accountId = typeof parsed.tokens?.account_id === 'string' ? parsed.tokens.account_id : null;
  const lastRefresh = typeof parsed.last_refresh === 'string' ? parsed.last_refresh : new Date().toISOString();

  if (!accessToken || !idToken || !refreshToken || !accountId) return false;

  const idClaims = decodeJwtPayload(idToken) ?? {};
  const email = typeof idClaims.email === 'string' ? idClaims.email : '';
  const accessClaims = decodeJwtPayload(accessToken) ?? {};
  const expSec = typeof accessClaims.exp === 'number'
    ? accessClaims.exp
    : (typeof idClaims.exp === 'number' ? idClaims.exp : Math.floor(Date.now() / 1000) + 3600);
  const expiredIso = new Date(expSec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

  await ensureDirsAsync();
  const target = getCliproxyCodexCredPath();

  let existing: string | null = null;
  try {
    existing = await readFile(target, 'utf8');
  } catch {
    existing = null;
  }
  const kept = keptCodexFields(existing);

  const creds: CliproxyCodexCredentials = {
    access_token: accessToken,
    id_token: idToken,
    refresh_token: refreshToken,
    account_id: accountId,
    last_refresh: lastRefresh,
    email,
    type: 'codex',
    expired: expiredIso,
    disabled: kept.disabled ?? false,
    ...(kept.priority !== undefined ? { priority: kept.priority } : {}),
    ...(kept.weight !== undefined ? { weight: kept.weight } : {}),
  };

  const serialized = JSON.stringify(creds, null, 2) + '\n';
  if (existing === serialized) return true;

  try {
    await writeFile(target, serialized, { mode: 0o600 });
  } catch {
    return false;
  }
  return true;
}

function parseBridgedGeminiApiKey(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as Partial<CliproxyGeminiCredentials>;
    return typeof parsed.api_key === 'string' && parsed.api_key.trim().length > 0
      ? parsed.api_key.trim()
      : null;
  } catch {
    return null;
  }
}

async function readBridgedGeminiApiKeyAsync(): Promise<string | null> {
  try {
    return parseBridgedGeminiApiKey(await readFile(getCliproxyGeminiCredPath(), 'utf8'));
  } catch {
    return null;
  }
}

function getCliproxyConfigExtraPath(): string {
  return join(getCliproxyDir(), 'config.extra.yaml');
}

/**
 * Ensure `config.yaml` holds the generated v8 config (see the module header).
 * It keeps a Gemini key that an earlier version bridged into auth-dir; nothing
 * bridges one now, because Gemini runs only on Antigravity (PAN-7431).
 */
async function ensureConfigFileAsync(): Promise<void> {
  await ensureDirsAsync();
  await writeCliproxyConfig({
    configPath: getCliproxyConfigPath(),
    extraPath: getCliproxyConfigExtraPath(),
    keyPath: getCliproxyManagementKeyPath(),
    host: CLIPROXY_HOST,
    port: CLIPROXY_PORT,
    clientKeyPath: getCliproxyClientKeyPath(),
    authDir: getCliproxyAuthDir(),
    geminiApiKey: await readBridgedGeminiApiKeyAsync(),
  });
}

export function isExecutableMode(
  mode: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'win32' || (mode & 0o111) !== 0;
}

export function isCliproxyInstalled(): boolean {
  const bin = getCliproxyBinary();
  if (!existsSync(bin)) return false;
  try {
    const st = statSync(bin);
    return st.isFile() && isExecutableMode(st.mode);
  } catch {
    return false;
  }
}

/** The pinned release version without the leading "v" (e.g. "7.1.39"). */
function expectedCliproxyVersion(): string {
  return CLIPROXY_RELEASE_VERSION.replace(/^v/, '');
}

/** Parse "CLIProxyAPI Version: 7.1.39, Commit: ..." → "7.1.39". */
export function parseCliproxyVersion(output: string): string | null {
  const m = output.match(/Version:\s*v?(\d+\.\d+\.\d+)/i);
  return m ? m[1] : null;
}

export function execFailureStdout(err: unknown): string {
  return (err as { stdout?: string | Buffer })?.stdout?.toString() ?? '';
}

/**
 * True only when the binary is present AND its reported version matches the
 * pinned `CLIPROXY_RELEASE_VERSION`. This is what gates (re)install: a presence-
 * only check meant bumping the pin never upgraded an existing binary, freezing
 * machines on whatever shipped first (PAN-1584 — stuck on 6.9.45, which breaks
 * gpt-5.5 work agents via a Codex "System messages are not allowed" rejection).
 * An unreadable version is treated as out-of-date so we re-pull rather than
 * trust a mystery binary. CLIProxyAPI (v7.2.113 through v8.0.71) deliberately does not define
 * `--version`: it prints this banner then exits 2, which avoids starting a server.
 */
export async function isCliproxyUpToDate(): Promise<boolean> {
  if (!isCliproxyInstalled()) return false;
  try {
    const { stdout } = await execAsync(`"${getCliproxyBinary()}" --version`, { timeout: 5_000, windowsHide: true });
    return parseCliproxyVersion(stdout) === expectedCliproxyVersion();
  } catch (err) {
    return parseCliproxyVersion(execFailureStdout(err)) === expectedCliproxyVersion();
  }
}

/**
 * Download + extract the cliproxy binary into ~/.overdeck/bin/cliproxy from
 * GitHub releases. The archive is checked against `managed-tools/pins.ts` first, so
 * a bad download leaves the installed binary alone (PAN-8103). Skips the download when the
 * installed binary already matches the pinned version unless `force`. Rejects with a clear message on
 * an unsupported platform, and on a network or extraction failure.
 */
export async function installCliproxy(
  force = false,
  deps: { asset?: ManagedToolAsset; fetchImpl?: typeof fetch } = {},
): Promise<void> {
  ensureDirs();
  if (!force && await isCliproxyUpToDate()) return;

  const pinned = deps.asset ?? managedToolAsset(MANAGED_TOOLS.cliproxy);
  if (!pinned) {
    throw new Error(
      `CLIProxyAPI does not publish a prebuilt binary for ${process.platform}/${process.arch}. `
      + `GPT subscription routing requires Linux or macOS on x64 or arm64, or Windows on x64.`,
    );
  }

  const tmpDir = join(getCliproxyDir(), `tmp-${randomBytes(6).toString('hex')}`);
  try {
    await fetchPinned(pinned, { file: `${tmpDir}.download`, dir: tmpDir }, deps.fetchImpl);

    const extracted = join(tmpDir, extractedBinaryName());
    if (!existsSync(extracted)) {
      throw new Error(`cliproxy archive did not contain expected ${extractedBinaryName()} binary`);
    }
    await chmod(extracted, 0o755);
    await (process.platform === 'win32' ? replaceRunningProgram : rename)(extracted, getCliproxyBinary());
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

const OLD_WINDOWS_BINARY = /^cliproxy-old-[0-9a-f]+\.exe$/;

/** Windows overwrites no program that runs, but renames it. The next install deletes what was moved aside. */
async function replaceRunningProgram(next: string, binary: string): Promise<void> {
  const old = (await readdir(BIN_DIR)).filter((name) => OLD_WINDOWS_BINARY.test(name));
  await Promise.all(old.map((name) => rm(join(BIN_DIR, name), { force: true }).catch(() => undefined)));
  if (!existsSync(binary)) return rename(next, binary);
  const aside = join(BIN_DIR, `cliproxy-old-${randomBytes(6).toString('hex')}.exe`);
  await rename(binary, aside);
  await rename(next, binary).catch(async (error: unknown) => {
    await rename(aside, binary);
    throw error;
  });
}

/** On Windows and in a trial (PAN-8467) CLIProxy comes with the first model that needs it. */
const comesWithModel = (): boolean => process.platform === 'win32' || isTrialProcess();

/** No model has needed CLIProxy yet: nothing starts it, and nothing calls it broken. */
export function cliproxyWaitsForModel(): boolean {
  return comesWithModel() && !isCliproxyInstalled();
}

export function readPidFile(): number | null {
  const pidPath = getCliproxyPidPath();
  if (!existsSync(pidPath)) return null;
  try {
    const pid = parseInt(readFileSync(pidPath, 'utf8').trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Env vars to inject into Claude Code (or any Anthropic-compatible client) so
 * that it routes model calls through the local cliproxy sidecar.
 */
export async function getCliproxyClientEnv(): Promise<Record<string, string>> {
  await ensureCliproxyForModel();
  return {
    ANTHROPIC_BASE_URL: CLIPROXY_BASE_URL,
    ANTHROPIC_AUTH_TOKEN: await ensureCliproxyClientKey(),
  };
}

export interface CliproxyClientKeyDeps {
  binaryCurrent: () => Promise<boolean>;
  writeConfig: () => Promise<void>;
}

async function acceptedClientKey(): Promise<string | null> {
  const key = await readClientKeyFile(getCliproxyClientKeyPath());
  if (key === null) return null;
  return (await configAcceptsClientKey(getCliproxyConfigPath(), key)) ? key : null;
}

let pendingClientKeyWrite: Promise<void> | null = null;

async function writeConfigForClientKey(deps: CliproxyClientKeyDeps): Promise<void> {
  if (!(await deps.binaryCurrent())) {
    throw new CliproxyError({
      operation: 'ensureCliproxyClientKey',
      message: 'CLIProxy, which connects this model to your ChatGPT sign-in, is not ready yet. Overdeck gets it by itself. Try again in a few minutes.',
    });
  }
  try {
    await deps.writeConfig();
  } catch (cause) {
    if (cause instanceof EmptyClientKeyError) throw cause;
    throw new CliproxyError({
      operation: 'ensureCliproxyClientKey',
      message: 'could not write the CLIProxy config; run pan restart --cliproxy',
      cause,
    });
  }
}

/**
 * The per-install CLIProxy client key (PAN-6255), with config.yaml
 * guaranteed to accept it. Only writeCliproxyConfig creates the key, so a
 * missing key or a config that does not list it triggers a config write,
 * but only when the binary is the pin. Otherwise it rejects and never
 * starts or restarts the proxy: a home without the binary still sees the
 * operator's live proxy on the port. Never logs the key.
 */
export async function ensureCliproxyClientKey(
  deps: CliproxyClientKeyDeps = {
    binaryCurrent: isCliproxyUpToDate,
    writeConfig: () => ensureConfigFileAsync(),
  },
): Promise<string> {
  try {
    const fast = await acceptedClientKey();
    if (fast !== null) return fast;

    // Concurrent first-use callers in this process share one config write, so
    // they cannot each create a different management key.
    pendingClientKeyWrite ??= writeConfigForClientKey(deps).finally(() => {
      pendingClientKeyWrite = null;
    });
    await pendingClientKeyWrite;

    const written = await acceptedClientKey();
    if (written !== null) return written;
    throw new CliproxyError({
      operation: 'ensureCliproxyClientKey',
      message: 'CLIProxy client key is unavailable; run pan restart --cliproxy',
    });
  } catch (cause) {
    if (cause instanceof EmptyClientKeyError) {
      throw new CliproxyError({
        operation: 'ensureCliproxyClientKey',
        message: `CLIProxy client-key file is empty; delete ${cause.path} and run pan restart --cliproxy`,
        cause,
      });
    }
    throw cause;
  }
}

// ─── Async lifecycle (safe for dashboard server — no execSync) ─────────────────

export async function waitForCliproxySpawn(
  child: Pick<ChildProcess, 'once' | 'removeListener' | 'pid' | 'unref'>,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const cleanup = () => {
      child.removeListener('spawn', onSpawn);
      child.removeListener('error', onError);
    };
    const onSpawn = () => {
      cleanup();
      if (!child.pid) {
        reject(new Error('Failed to spawn cliproxy'));
        return;
      }
      child.unref();
      resolve(child.pid);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };

    child.once('spawn', onSpawn);
    child.once('error', onError);
  });
}

/** Check whether the cliproxy TCP port is accepting connections. */
async function checkCliproxyPortTask(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(CLIPROXY_PORT, CLIPROXY_HOST);
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

/**
 * Whether cliproxy is running: our pidfile's process is alive, or something is
 * listening on the cliproxy port without our pidfile. Safe for the event loop.
 */
export async function isCliproxyRunning(): Promise<boolean> {
  const pid = readPidFile();
  if (pid && isProcessAlive(pid)) return true;
  return checkCliproxyPortTask();
}

/**
 * Stop cliproxy: best-effort SIGTERM via the pidfile, then clear anything else
 * bound to the port (stale or manually started instances) and remove the
 * pidfile. Safe for the event loop.
 */
export async function stopCliproxy(): Promise<void> {
  const pid = readPidFile();
  if (pid && isProcessAlive(pid)) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  // Fallback: kill any process still holding the port.
  // Use fuser instead of lsof | xargs kill — busybox lsof on Alpine ignores -t/-i
  // and lists ALL processes, which xargs then tries to kill (including PID 1).
  try {
    await execAsync(`fuser -k -TERM ${CLIPROXY_PORT}/tcp 2>/dev/null || true`, { windowsHide: true });
  } catch { /* ignore */ }
  try {
    if (existsSync(getCliproxyPidPath())) {
      const { unlinkSync } = await import('fs');
      unlinkSync(getCliproxyPidPath());
    }
  } catch { /* ignore */ }
}

/**
 * Start cliproxy in the background. A running proxy on the pinned binary only
 * gets its config refreshed (CLIProxy hot-reloads it). A running stale proxy
 * is upgraded (PAN-5282): download the pin first, then stop the old proxy,
 * write the v8 config and spawn — so a v7 proxy never hot-reloads a v8 config,
 * and a failed download leaves the old proxy running with its config untouched.
 * A stopped proxy is installed or upgraded (PAN-1584) before the config write
 * and spawn. On Windows a missing CLIProxy is left missing unless `download` (PAN-8131).
 * Safe for the event loop.
 */
export async function startCliproxy({ download = false }: { download?: boolean } = {}): Promise<void> {
  if (!download && cliproxyWaitsForModel()) return;
  await ensureDirsAsync();
  // Best-effort bridge; if the user hasn't logged into Codex yet, cliproxy
  // will still start but subscription auth won't be available until they do.
  try { await bridgeCodexAuthToCliproxy(); } catch { /* non-fatal */ }

  const plan = planCliproxyStart({
    running: await isCliproxyRunning(),
    binaryCurrent: await isCliproxyUpToDate(),
  });
  if (plan === 'write-config-only') {
    await ensureConfigFileAsync();
    return;
  }
  if (plan === 'upgrade-running') {
    console.log(`[cliproxy] upgrading the running CLIProxy to ${CLIPROXY_RELEASE_VERSION}`);
    // Download first: on failure the old proxy keeps running and config.yaml is untouched.
    await installCliproxy();
    await stopCliproxy();
    await new Promise((r) => setTimeout(r, 500)); // let the port release, as restartCliproxy does
  } else if (plan === 'install-write-spawn') {
    await installCliproxy();
  }
  await ensureConfigFileAsync();

  const bin = getCliproxyBinary();
  const config = getCliproxyConfigPath();
  const logPath = getCliproxyLogPath();

  const { closeSync, openSync } = await import('fs');
  const logFd = openSync(logPath, 'a');

  try {
    const child = spawn(bin, ['-config', config], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      cwd: getCliproxyDir(),
      windowsHide: true,
    });
    const pid = await waitForCliproxySpawn(child);
    writeFileSync(getCliproxyPidPath(), String(pid));
  } finally {
    closeSync(logFd);
  }
}

/** Restart cliproxy asynchronously: stop, wait 500ms, start. Safe for the event loop. */
export async function restartCliproxy(options: { download?: boolean } = {}): Promise<void> {
  await stopCliproxy();
  await new Promise((r) => setTimeout(r, 500));
  await startCliproxy(options);
}

const MODEL_START_LIMIT_MS = 15_000;

export interface CliproxyForModelDeps {
  running: () => Promise<boolean>;
  start: () => Promise<void>;
  answers: () => Promise<boolean>;
}

async function loadCliproxyForModel(deps: CliproxyForModelDeps): Promise<void> {
  try {
    await deps.start();
    const deadline = Date.now() + MODEL_START_LIMIT_MS;
    while (!(await deps.answers())) {
      if (Date.now() >= deadline) throw new Error(`it did not answer within ${MODEL_START_LIMIT_MS / 1000} seconds`);
      await new Promise((r) => setTimeout(r, 250));
    }
  } catch (cause) {
    throw new CliproxyError({
      operation: 'ensureCliproxyForModel',
      message: 'CLIProxy, which connects this model to your ChatGPT sign-in, could not be loaded: '
        + (cause instanceof Error ? cause.message : String(cause)),
      cause,
    });
  }
}

let pendingModelStart: Promise<void> | null = null;

/**
 * Windows and a trial: a model that uses the ChatGPT sign-in is about to start, so download and start CLIProxy when it
 * does not run (PAN-8131). Launches at the same time share one start. Elsewhere it does nothing.
 */
export async function ensureCliproxyForModel(
  deps: CliproxyForModelDeps = {
    running: isCliproxyRunning,
    start: () => startCliproxy({ download: true }),
    answers: checkCliproxyPortTask,
  },
): Promise<void> {
  if (!comesWithModel()) return;
  if (pendingModelStart === null && await deps.running()) return;
  pendingModelStart ??= loadCliproxyForModel(deps).finally(() => {
    pendingModelStart = null;
  });
  await pendingModelStart;
}
