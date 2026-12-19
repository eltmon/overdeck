/**
 * PAN-4264: which logical Overdeck subsystem is spending GitHub quota.
 *
 * A caller sets its name once around a unit of work with `withGitHubCaller`;
 * every metered GitHub call inside it (`runGh`, the App REST door) reads the
 * name with `currentGitHubCaller` and records it in the ledger.
 *
 * PAN-6698: a door function that serves one subsystem names a default with
 * `withDefaultGitHubCaller`, which applies only when no enclosing context
 * named a caller. So a read-model poller that calls the door inside its own
 * `withGitHubCaller` keeps its name, and its pause gating. A write (merge,
 * commit status, check run) uses `withGitHubCaller` itself, so no enclosing
 * poller context can make it skippable.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { GitHubQuotaCaller } from '@overdeck/contracts';

const githubCaller = new AsyncLocalStorage<GitHubQuotaCaller>();

/** Run `fn` with `caller` as the GitHub quota caller for every call it makes. */
export function withGitHubCaller<T>(caller: GitHubQuotaCaller, fn: () => Promise<T>): Promise<T> {
  return githubCaller.run(caller, fn);
}

/** Run `fn` as `caller` unless an enclosing `withGitHubCaller` already named one. */
export function withDefaultGitHubCaller<T>(caller: GitHubQuotaCaller, fn: () => Promise<T>): Promise<T> {
  return githubCaller.getStore() === undefined ? githubCaller.run(caller, fn) : fn();
}

/**
 * PAN-6698 FR-3: what a door records for a call nobody named. Under a test
 * runner it throws, so an unlabelled call is fixed where it is made. In
 * production it records `production` (`other`, or `app-rest` at the App
 * door), and `pan doctor github-quota` shows it.
 */
export function unlabelledGitHubCaller<T extends GitHubQuotaCaller>(door: string, production: T): T {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST) throw new Error(`${door}: no GitHub caller`);
  return production;
}

/** The caller set by the nearest enclosing `withGitHubCaller`, if any. */
export function currentGitHubCaller(): GitHubQuotaCaller | undefined {
  return githubCaller.getStore();
}
