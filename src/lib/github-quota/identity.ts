/**
 * PAN-4264: the `gh` account login, for the quota banner and doctor output.
 *
 * Read once per process with `gh api user --jq .login` (1 REST point) and kept
 * in memory only. The login is shown locally and is never sent to telemetry
 * (NFR-3). A failed read is retried only after `LOGIN_RETRY_MS`: the snapshot
 * publisher asks every 30 seconds, and on a host without an authenticated gh
 * (or during the very rate limit this reports) a retry per tick would spawn
 * gh — and record a refusal — twice a minute. When the network gave no answer
 * the next try comes after a minute (PAN-7396): that says nothing about gh.
 */

import { isNoAnswer } from './no-answer.js';
import { GitHubQuotaPausedError, GitHubRateLimitedError } from './pause-gate.js';
import { runGh, type GhExecFn } from './run-gh.js';

export const LOGIN_RETRY_MS = 10 * 60_000;
export const LOGIN_NO_ANSWER_RETRY_MS = 60_000;

let login: Promise<string | null> | null = null;
let retryAt: number | null = null;
let unanswered = false;

export function getGitHubLogin(exec?: GhExecFn): Promise<string | null> {
  if (login) return login;
  if (retryAt !== null && Date.now() < retryAt) return Promise.resolve(null);
  login = runGh(['api', 'user', '--jq', '.login'], {
    caller: 'quota-sampler',
    timeout: 15_000,
    ...(exec ? { exec } : {}),
  }).then(({ stdout }) => {
    const value = stdout.trim();
    if (!value) throw new Error('empty login');
    retryAt = null;
    unanswered = false;
    return value;
  }).catch((error: unknown) => {
    login = null;
    unanswered = isNoAnswer(error);
    const refused = error instanceof GitHubRateLimitedError || error instanceof GitHubQuotaPausedError;
    retryAt = Date.now() + (unanswered && !refused ? LOGIN_NO_ANSWER_RETRY_MS : LOGIN_RETRY_MS);
    return null;
  });
  return login;
}

/** True when the last read got no answer, so a null login does not mean that gh is signed out. */
export function isGitHubLoginUnknown(): boolean {
  return unanswered;
}

/** Forget the memoized login and failure (tests only). */
export function resetGitHubLoginForTests(): void {
  login = null;
  retryAt = null;
  unanswered = false;
}
