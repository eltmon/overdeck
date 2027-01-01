/**
 * First-run probes (PAN-4282 D1): whether Claude and `gh` are logged in, and
 * whether this host's terminal backend can serve agents right now.
 *
 * Each check is memoized for 60 s (the memo stores the in-flight promise, so
 * concurrent callers share one probe), bypassed with `{ force: true }`. A
 * rejected probe deletes its memo entry so the next call retries instead of
 * caching a failure. The dashboard's `/api/prerequisites` report and
 * `pan doctor` both call these directly; this module imports nothing from
 * `src/dashboard/`.
 */

import { Effect } from 'effect';
import { getClaudeAuthStatus } from './claude-auth.js';
import { runGh } from './github-quota/run-gh.js';
import { isGhTokenGood } from './github-quota/user-token.js';
import { connectHerdrSocket } from './herdr-setup/server-probe.js';
import { hostTerminalBackendName, probeHerdrAvailability } from './terminal-backends/select.js';
import type { TerminalBackendName } from './terminal-backends/types.js';

const MEMO_TTL_MS = 60_000;

export interface ClaudeLoginCheck {
  readonly ok: boolean;
  readonly detail: string;
}

export interface GhLoginCheck {
  readonly installed: boolean;
  readonly ok: boolean;
}

export interface HostBackendCheck {
  readonly name: TerminalBackendName;
  readonly available: boolean;
  readonly reason: string | null;
}

export interface CheckOptions {
  readonly force?: boolean;
}

const memo = new Map<string, { readonly at: number; readonly value: Promise<unknown> }>();

function memoized<T>(key: string, force: boolean | undefined, probe: () => Promise<T>): Promise<T> {
  const cached = memo.get(key);
  if (!force && cached && Date.now() - cached.at < MEMO_TTL_MS) {
    return cached.value as Promise<T>;
  }
  const value = probe().catch((cause) => {
    memo.delete(key);
    throw cause;
  });
  memo.set(key, { at: Date.now(), value });
  return value;
}

async function probeClaudeLogin(): Promise<ClaudeLoginCheck> {
  const status = await Effect.runPromise(getClaudeAuthStatus());
  const ok = (status.loggedIn && !status.expired) || status.hasAnthropicApiKey;
  let detail: string;
  if (status.loggedIn && !status.expired) {
    detail = `Signed in (${status.subscriptionType ?? 'unknown'})`;
  } else if (status.hasAnthropicApiKey) {
    detail = 'Using ANTHROPIC_API_KEY';
  } else if (status.loggedIn && status.expired) {
    detail = 'Sign-in expired';
  } else {
    detail = 'Not signed in';
  }
  return { ok, detail };
}

/** Only the yes comes without a request, and only while no person asks for a new check (PAN-7755). Every other answer is GitHub's. */
async function probeGhLogin(force: boolean): Promise<GhLoginCheck> {
  if (!force && await isGhTokenGood()) return { installed: true, ok: true };
  try {
    // Caller `cli` is never paused: a quota pause must not read as "not signed in" (PAN-6698).
    await runGh(['auth', 'status'], { caller: 'cli', timeout: 5000 });
    return { installed: true, ok: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { installed: false, ok: false };
    }
    return { installed: true, ok: false };
  }
}

async function probeHostBackend(options?: CheckOptions & { tmuxFound?: boolean }): Promise<HostBackendCheck> {
  const name = await hostTerminalBackendName();
  if (name === 'tmux') {
    const available = options?.tmuxFound ?? true;
    return { name, available, reason: available ? null : 'tmux is not installed.' };
  }
  const probe = await probeHerdrAvailability();
  // PAN-7052: after a host reboot the socket file is still there with nothing listening on it.
  // On Windows that file is a marker beside a pipe, and the pipe is then absent (PAN-531).
  const answer = probe.available ? await connectHerdrSocket(probe.socket) : null;
  if (answer === 'refused' || answer === 'absent') {
    return { name, available: false, reason: `Herdr is installed but its session server is not running: ${probe.socket} refuses connections.` };
  }
  return { name, available: probe.available, reason: probe.reason ?? null };
}

export function checkClaudeLogin(options?: CheckOptions): Promise<ClaudeLoginCheck> {
  return memoized('claude', options?.force, probeClaudeLogin);
}

/** PAN-8316: a start found somebody signed in, so an answer from before the sign-in no longer counts. */
export function forgetClaudeLogin(): void {
  memo.delete('claude');
}

export function checkGhLogin(options?: CheckOptions): Promise<GhLoginCheck> {
  return memoized('gh', options?.force, () => probeGhLogin(options?.force === true));
}

export function checkHostBackend(options?: CheckOptions & { tmuxFound?: boolean }): Promise<HostBackendCheck> {
  return memoized('backend', options?.force, () => probeHostBackend(options));
}

/** Drop every memoized check result: after a setup install ended (PAN-6557), and between tests. */
export function resetFirstRunCheckMemo(): void {
  memo.clear();
}
