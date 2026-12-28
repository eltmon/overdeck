/**
 * PAN-7396: the real store and reader over a `SimulatedGitHub`, registered as
 * this process's local GitHub state, for tests of what reads it.
 */
import { localStateFrom } from '../local-view.js';
import { setGitHubLocalState } from '../local-state.js';
import { GitHubStateReader, type GitHubStateReaderDeps } from '../reader.js';
import { GitHubStateStore } from '../store.js';
import type { SimulatedGitHub } from './simulated-github.js';

export interface LocalReaderWorld {
  store: GitHubStateStore;
  reader: GitHubStateReader;
  stop: () => void;
}

/** Long enough for the first pulse and the checks it asks for. */
export const SEEDED_MS = 30 * 60_000;

export function startLocalReader(github: SimulatedGitHub, overrides: Partial<GitHubStateReaderDeps> = {}): LocalReaderWorld {
  const store = new GitHubStateStore();
  const reader = new GitHubStateReader({
    store, graphql: github.graphql, rest: github.rest as GitHubStateReaderDeps['rest'],
    readCi: async () => undefined, ciBranch: () => 'main', ciUnsettled: () => ({ running: false, unidentified: false }), ciEventsAgree: () => false,
    listRepositories: async () => [...github.repositories.keys()],
    interest: async (repository) => new Set(store.listOpenPrs(repository).map((record) => record.key.number)),
    planOf: () => 'not-known', heldPullRequests: () => [], heldRepositories: async () => [], webhooksArrive: () => false, attended: async () => true, poolOf: async () => 'user', ...overrides,
  });
  const unregister = setGitHubLocalState(localStateFrom((repository) => reader.view(repository), {
    refresh: (options) => reader.refresh(options?.repository, options?.changed), hold: (repository) => reader.hold(repository), onChange: (listener) => reader.onChange(listener),
  }));
  reader.start();
  return { store, reader, stop: () => { reader.stop(); unregister(); } };
}
