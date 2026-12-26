/**
 * PAN-6698: how the webhook route hands payloads to the GitHub state store.
 * Readers use `local-state.ts`. Only the primary dashboard registers one, and only when
 * `github_reader.mode` is not `off`; every other process finds none. A leaf
 * module, so neither side loads the other.
 */
import type { GitHubStatePayload } from './reducers.js';

export interface KnownHeadBranch {
  branch: string;
  fromFork: boolean;
}

export interface ActiveGitHubState {
  onWebhook: (event: string, payload: GitHubStatePayload) => void;
  headBranchOf: (repository: string, number: number) => KnownHeadBranch | null;
}

let active: ActiveGitHubState | null = null;

/** Returns the function that takes the registration back. */
export function setActiveGitHubState(next: ActiveGitHubState): () => void {
  active = next;
  return () => { if (active === next) active = null; };
}

/** Hand one accepted webhook to the store. Never throws: the store must not fail a webhook's other work. */
export function noteGitHubWebhook(event: string, payload: unknown): void {
  try {
    active?.onWebhook(event, payload as GitHubStatePayload);
  } catch (error) {
    console.warn(`[github-state] ${event} webhook not applied: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The head branch of a PR the store knows, else null. */
export function knownHeadBranch(repository: string, number: number): KnownHeadBranch | null {
  return active?.headBranchOf(repository, number) ?? null;
}
