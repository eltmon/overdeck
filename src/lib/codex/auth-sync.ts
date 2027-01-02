/**
 * Keeps two copies of a Codex sign-in (`auth.json`) in step: the newest refresh wins.
 *
 * OpenAI gives a new refresh token on every refresh and revokes the older one, so a copy that falls
 * behind signs its owner out. Two places need copies: a Fly machine (PAN-4296,
 * `anywhere/fly/codex-auth.ts`) and a conversation on Windows (PAN-8322), where a standard user may
 * make no symbolic link. A hard link does not help there: Codex saves through a new file and a
 * rename, which splits the two names at the first refresh.
 *
 * On Windows `~/.codex/auth.json` is the **native file** and `auth.json` in a conversation's Codex
 * home is the **copy**. The Codex host repeats the step every second. That is soon enough, because
 * Codex reads its file again before a refresh and skips the refresh when the file has changed. Two
 * conversations that refresh within the same second can still revoke each other's token. Codex takes
 * no lock on its file, so a sign-in that it saves between our read and our rename can be lost too;
 * signing in again repairs both.
 *
 * Nothing here logs or throws, so no token can reach a log line or an error message.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

type CodexAuthMode = 'chatgpt' | 'api-key' | 'unknown';

export interface CodexAuthSnapshot {
  raw: string;
  mode: CodexAuthMode;
  accountId: string | null;
  lastRefreshMs: number | null;
  /** ChatGPT sign-in with all four tokens (`access_token`, `id_token`, `refresh_token`, `account_id`). */
  complete: boolean;
  /** The sign-in's content (D-3), compared instead of bytes; null for `unknown`. */
  key: string | null;
}

export type CodexAuthSyncAction = 'push' | 'pull' | 'none';

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

function unknownSnapshot(raw: string): CodexAuthSnapshot {
  return { raw, mode: 'unknown', accountId: null, lastRefreshMs: null, complete: false, key: null };
}

/** Parse a native Codex `auth.json`. Bad JSON, or neither tokens nor an API key, is `unknown`. */
export function parseCodexAuthSnapshot(raw: string): CodexAuthSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return unknownSnapshot(raw);
  }
  if (typeof parsed !== 'object' || parsed === null) return unknownSnapshot(raw);
  const file = parsed as { OPENAI_API_KEY?: unknown; last_refresh?: unknown; tokens?: unknown };
  const tokens = (typeof file.tokens === 'object' && file.tokens !== null ? file.tokens : {}) as Record<string, unknown>;

  if (typeof tokens.access_token === 'string') {
    const accessToken = text(tokens.access_token);
    const idToken = text(tokens.id_token);
    const refreshToken = text(tokens.refresh_token);
    const accountId = text(tokens.account_id);
    const lastRefresh = typeof file.last_refresh === 'string' ? file.last_refresh : null;
    const lastRefreshMs = lastRefresh === null ? null : Date.parse(lastRefresh);
    return {
      raw,
      mode: 'chatgpt',
      accountId,
      lastRefreshMs: lastRefreshMs === null || Number.isNaN(lastRefreshMs) ? null : lastRefreshMs,
      complete: accessToken !== null && idToken !== null && refreshToken !== null && accountId !== null,
      key: JSON.stringify([tokens.access_token, tokens.id_token ?? null, tokens.refresh_token ?? null, tokens.account_id ?? null, lastRefresh]),
    };
  }

  const apiKey = text(file.OPENAI_API_KEY);
  if (apiKey !== null) {
    return { raw, mode: 'api-key', accountId: null, lastRefreshMs: null, complete: false, key: apiKey };
  }
  return unknownSnapshot(raw);
}

/**
 * Newest refresh wins (PAN-4296 D-3), rules in order; `vm` is the copy, on a VM or in a conversation:
 * 1. home missing or `unknown` ⇒ none; 2. VM missing or `unknown` ⇒ push;
 * 3. same mode and same key ⇒ none; 4. both ChatGPT, same non-empty account,
 * complete VM copy, strictly newer VM `last_refresh` ⇒ pull; 5. otherwise push
 * (home decides which account is signed in).
 */
export function decideCodexAuthSync(home: CodexAuthSnapshot | null, vm: CodexAuthSnapshot | null): CodexAuthSyncAction {
  if (home === null || home.mode === 'unknown') return 'none';
  if (vm === null || vm.mode === 'unknown') return 'push';
  if (home.mode === vm.mode && home.key === vm.key) return 'none';
  if (
    home.mode === 'chatgpt' &&
    vm.mode === 'chatgpt' &&
    home.accountId !== null &&
    home.accountId === vm.accountId &&
    vm.complete &&
    home.lastRefreshMs !== null &&
    vm.lastRefreshMs !== null &&
    vm.lastRefreshMs > home.lastRefreshMs
  ) {
    return 'pull';
  }
  return 'push';
}

const STEP_MS = 1_000;

/** The sign-in in the file, or null when there is no file. Throws when Windows does not let us read it now. */
function readSnapshot(path: string): CodexAuthSnapshot | null {
  try {
    return parseCodexAuthSnapshot(readFileSync(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Replaces `path` in one step, so no reader sees half a file. A link keeps its name, and its target changes. */
function replaceFile(path: string, raw: string): void {
  let target = path;
  try {
    target = realpathSync(path);
  } catch {
    // Not there yet.
  }
  const temp = join(dirname(target), `.auth.json.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, raw, { mode: 0o600 });
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** `held`: a file could not be read or replaced now, for example because Windows holds it. Nothing changed. */
function step(copyPath: string, nativePath: string): CodexAuthSyncAction | 'held' {
  try {
    const native = readSnapshot(nativePath);
    const copy = readSnapshot(copyPath);
    const action = decideCodexAuthSync(native, copy);
    if (action === 'pull') replaceFile(nativePath, copy!.raw);
    if (action === 'push') replaceFile(copyPath, native!.raw);
    return action;
  } catch {
    return 'held';
  }
}

/** One step. `pull` writes the copy to the native file, `push` the native file to the copy; `none` wrote nothing. */
export function syncCodexAuthCopy(copyPath: string, nativePath: string): CodexAuthSyncAction {
  const action = step(copyPath, nativePath);
  return action === 'held' ? 'none' : action;
}

/** Changes when the file does; null when there is none. */
function stampOf(path: string): string | null {
  const stats = statSync(path, { throwIfNoEntry: false });
  return stats ? `${stats.size}:${stats.mtimeMs}` : null;
}

function holdsOtherApiKey(copyPath: string, nativePath: string): boolean {
  try {
    const copy = readSnapshot(copyPath);
    return copy?.mode === 'api-key' && copy.key !== readSnapshot(nativePath)?.key;
  } catch {
    return false;
  }
}

/** Repeats the step every second while the host runs; the timer is unref'ed. Returns the stop function, which does one last step. */
export function startCodexAuthSync(copyPath: string, nativePath: string): () => void {
  // A Codex that runs in the native home itself has no copy.
  if (copyPath === nativePath) return () => undefined;
  // PAN-8474: the copy holds an API key of Overdeck's own; the user's sign-in would replace it.
  if (holdsOtherApiKey(copyPath, nativePath)) return () => undefined;
  let settled: string | undefined;
  const tick = (): void => {
    let stamps: string;
    try {
      stamps = JSON.stringify([stampOf(copyPath), stampOf(nativePath)]);
    } catch {
      return;
    }
    if (stamps === settled) return;
    // Only a step without a write settles: after a write, or a held file, the next tick looks again.
    settled = step(copyPath, nativePath) === 'none' ? stamps : undefined;
  };
  tick();
  const timer = setInterval(tick, STEP_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    tick();
  };
}
