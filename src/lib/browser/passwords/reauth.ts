// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser-passwords/browser-password-reauth.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046 (PRD WI-7, D-9, §5.6, CP-10.3): structure only. Orca asks Touch ID on the local Mac and
// passes without a prompt where it has none. Overdeck's server is reachable from other devices and
// from agents holding tokens, so a person types the server user's OS password in the dashboard and
// the server checks it; with no verifier, Reveal and Copy answer `unavailable`, because nothing
// else proves yet who asks.
// Kept from Orca: a 5-minute grace after any success (reveal or fill).
//
// Verifiers (password on stdin only, never in args or a log; 10 s timeout; stderr discarded):
//   - Linux: the first existing `unix_chkpwd`, args `[username, 'nonull']`, stdin `password + '\0'`;
//     exit 0 = right, 7 (PAM_AUTH_ERR) = wrong, anything else = the verifier failed. The helper is
//     setgid `shadow`; under `NoNewPrivs: 1` it cannot read the shadow file and answers 7 for every
//     password, so `method()` is `unavailable` then.
//   - macOS: `osascript -l JavaScript -` running an OpenDirectory `verifyPasswordError` script read
//     from stdin; prints `ok` or `no`. Unit-tested only (CP-10.3).
//   - Windows: PowerShell `PrincipalContext('Machine').ValidateCredentials` with the password base64
//     on stdin; prints `ok` or `no`. Unit-tested only (CP-10.3).
//
// Five wrong passwords within 5 minutes lock re-auth server-wide for 60 s. A verifier failure is not
// a wrong password and does not count. A `fill` success for a tab also returns a one-time fill
// ticket valid 60 s for that tab.
import { randomUUID } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import type { BrowserPasswordReauthMethod } from '@overdeck/contracts';

import { runProcess, type RunProcess } from './run-process.js';

export const REAUTH_GRACE_MS = 300_000;
export const REAUTH_MAX_FAILURES = 5;
export const REAUTH_FAILURE_WINDOW_MS = 300_000;
export const REAUTH_LOCK_MS = 60_000;
export const FILL_TICKET_TTL_MS = 60_000;
export const VERIFIER_TIMEOUT_MS = 10_000;

export const UNIX_CHKPWD_PATHS = [
  '/usr/sbin/unix_chkpwd',
  '/sbin/unix_chkpwd',
  '/usr/bin/unix_chkpwd',
  '/run/wrappers/bin/unix_chkpwd',
] as const;
const OSASCRIPT = '/usr/bin/osascript';
const PAM_AUTH_ERR = 7;

export interface ReauthDeps {
  readonly platform: NodeJS.Platform;
  /** The OS user that runs the server (`os.userInfo().username`). */
  readonly username: () => string;
  readonly exists: (path: string) => Promise<boolean>;
  readonly run: RunProcess;
  readonly now: () => number;
  /** `/proc/self/status`, or null when it cannot be read. */
  readonly readProcStatus?: () => Promise<string | null>;
  readonly env?: NodeJS.ProcessEnv;
}

export type ReauthPurpose = 'reveal' | 'fill';

export type ReauthResult =
  | { readonly ok: true; readonly fillTicket?: string }
  | {
      readonly ok: false;
      readonly reason: 'wrong' | 'locked' | 'unavailable' | 'failed';
      readonly retryAfterSeconds?: number;
    };

export interface Reauth {
  readonly method: () => Promise<BrowserPasswordReauthMethod>;
  readonly verify: (input: {
    readonly password: string;
    readonly credentialKey: string;
    readonly purpose: ReauthPurpose;
    readonly tabId?: string;
  }) => Promise<ReauthResult>;
  /** True within 5 minutes of a success by the same credential. */
  readonly hasGrace: (credentialKey: string) => boolean;
  /** Consumes `ticket`; true only for an unexpired ticket of `tabId`. */
  readonly takeFillTicket: (ticket: string | undefined, tabId: string) => boolean;
}

type Verifier = (password: string) => Promise<'ok' | 'wrong' | 'failed'>;

/** The JXA OpenDirectory check; the user and password are embedded as JSON in the script on stdin. */
const darwinScript = (username: string, password: string) =>
  [
    "ObjC.import('OpenDirectory');",
    'function run() {',
    '  const node = $.ODNode.nodeWithSessionTypeError($.ODSession.defaultSession, $.kODNodeTypeLocalNodes, null);',
    `  const record = node.recordWithRecordTypeNameAttributesError($.kODRecordTypeUsers, ${JSON.stringify(username)}, null, null);`,
    "  if (!record || record.isNil()) return 'no';",
    `  return record.verifyPasswordError(${JSON.stringify(password)}, null) ? 'ok' : 'no';`,
    '}',
  ].join('\n');

const WINDOWS_SCRIPT =
  'Add-Type -AssemblyName System.DirectoryServices.AccountManagement;' +
  '$b=[Console]::In.ReadToEnd().Trim();' +
  '$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b));' +
  '$c=New-Object System.DirectoryServices.AccountManagement.PrincipalContext([System.DirectoryServices.AccountManagement.ContextType]::Machine);' +
  "if($c.ValidateCredentials($env:USERNAME,$p)){[Console]::Out.Write('ok')}else{[Console]::Out.Write('no')}";

const powershellPath = (env: NodeJS.ProcessEnv): string | null => {
  const windowsRoot = env.SystemRoot ?? env.WINDIR;
  return windowsRoot ? `${windowsRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : null;
};

const okOrNo = (code: number | null, stdout: string): 'ok' | 'wrong' | 'failed' => {
  if (code !== 0) return 'failed';
  const answer = stdout.trim();
  return answer === 'ok' ? 'ok' : answer === 'no' ? 'wrong' : 'failed';
};

const defaultExists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

const defaultReadProcStatus = () => readFile('/proc/self/status', 'utf8').catch(() => null);

/** The server's own re-auth: real processes, the real clock and the server's OS user. */
export const defaultReauthDeps = (): ReauthDeps => ({
  platform: process.platform,
  username: () => userInfo().username,
  exists: defaultExists,
  run: runProcess,
  now: Date.now,
});

export function createReauth(deps: ReauthDeps): Reauth {
  let verifier: Promise<Verifier | null> | null = null;
  let failures: number[] = [];
  let lockedUntil = 0;
  const grace = new Map<string, number>();
  const tickets = new Map<string, { readonly tabId: string; readonly expiresAt: number }>();

  const findVerifier = async (): Promise<Verifier | null> => {
    const run = (command: string, args: readonly string[], stdin: Buffer) =>
      deps.run(command, args, stdin, VERIFIER_TIMEOUT_MS);
    switch (deps.platform) {
      case 'linux': {
        const status = await (deps.readProcStatus ?? defaultReadProcStatus)();
        if (status !== null && /^NoNewPrivs:\s*1\s*$/m.test(status)) return null;
        let helper: string | null = null;
        for (const candidate of UNIX_CHKPWD_PATHS) {
          if (await deps.exists(candidate)) {
            helper = candidate;
            break;
          }
        }
        if (helper === null) return null;
        const path = helper;
        return async (password) => {
          const result = await run(path, [deps.username(), 'nonull'], Buffer.from(`${password}\0`, 'utf8'));
          return result.code === 0 ? 'ok' : result.code === PAM_AUTH_ERR ? 'wrong' : 'failed';
        };
      }
      case 'darwin': {
        if (!(await deps.exists(OSASCRIPT))) return null;
        return async (password) => {
          const result = await run(
            OSASCRIPT,
            ['-l', 'JavaScript', '-'],
            Buffer.from(darwinScript(deps.username(), password), 'utf8'),
          );
          return okOrNo(result.code, result.stdout);
        };
      }
      case 'win32': {
        const powershell = powershellPath(deps.env ?? process.env);
        if (powershell === null || !(await deps.exists(powershell))) return null;
        return async (password) => {
          const result = await run(
            powershell,
            ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', WINDOWS_SCRIPT],
            Buffer.from(Buffer.from(password, 'utf8').toString('base64'), 'utf8'),
          );
          return okOrNo(result.code, result.stdout);
        };
      }
      default:
        return null;
    }
  };

  const getVerifier = () => (verifier ??= findVerifier().catch(() => null));

  const method = async (): Promise<BrowserPasswordReauthMethod> =>
    (await getVerifier()) ? 'system-password' : 'unavailable';

  const recordWrong = (now: number) => {
    failures = [...failures.filter((at) => now - at < REAUTH_FAILURE_WINDOW_MS), now];
    if (failures.length >= REAUTH_MAX_FAILURES) {
      lockedUntil = now + REAUTH_LOCK_MS;
      failures = [];
    }
  };

  // One attempt at a time: a burst of parallel attempts would all pass the lock check before any
  // wrong answer is recorded, so each attempt waits for the one before it (FR-6).
  let attempts: Promise<unknown> = Promise.resolve();
  const verify: Reauth['verify'] = (input) => {
    const attempt = attempts.then(() => verifyOne(input));
    attempts = attempt.catch(() => undefined);
    return attempt;
  };

  const verifyOne: Reauth['verify'] = async (input) => {
    const check = await getVerifier();
    if (!check) return { ok: false, reason: 'unavailable' };
    const start = deps.now();
    if (start < lockedUntil) {
      return { ok: false, reason: 'locked', retryAfterSeconds: Math.ceil((lockedUntil - start) / 1000) };
    }
    if (!input.password) {
      recordWrong(start);
      return { ok: false, reason: 'wrong' };
    }
    let answer: 'ok' | 'wrong' | 'failed';
    try {
      answer = await check(input.password);
    } catch {
      answer = 'failed';
    }
    const now = deps.now();
    if (answer === 'failed') return { ok: false, reason: 'failed' };
    if (answer === 'wrong') {
      recordWrong(now);
      return { ok: false, reason: 'wrong' };
    }
    failures = [];
    grace.set(input.credentialKey, now);
    if (input.purpose !== 'fill' || input.tabId === undefined) return { ok: true };
    for (const [ticket, entry] of tickets) {
      if (entry.expiresAt <= now) tickets.delete(ticket);
    }
    const fillTicket = randomUUID();
    tickets.set(fillTicket, { tabId: input.tabId, expiresAt: now + FILL_TICKET_TTL_MS });
    return { ok: true, fillTicket };
  };

  const hasGrace = (credentialKey: string): boolean => {
    const at = grace.get(credentialKey);
    return at !== undefined && deps.now() - at < REAUTH_GRACE_MS;
  };

  const takeFillTicket = (ticket: string | undefined, tabId: string): boolean => {
    if (!ticket) return false;
    const entry = tickets.get(ticket);
    // Single use: any attempt consumes it, so a ticket offered for the wrong tab is gone too.
    tickets.delete(ticket);
    return entry !== undefined && entry.tabId === tabId && deps.now() < entry.expiresAt;
  };

  return { method, verify, hasGrace, takeFillTicket };
}

let defaultReauth: Reauth | null = null;

/** The server's one re-auth: its grace, attempt limit and fill tickets are shared by the routes and the tabs. */
export function defaultBrowserPasswordReauth(): Reauth {
  defaultReauth ??= createReauth(defaultReauthDeps());
  return defaultReauth;
}
