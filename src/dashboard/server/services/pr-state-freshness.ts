/**
 * PAN-7396: when the local GitHub state changes, the issues whose pull requests
 * changed are shown anew, through the coalescer that serves the webhooks. This
 * is how a page learns of a change in a repository that sends no webhooks: the
 * pulse finds it.
 */
import { gitHubLocalState } from '../../../lib/github-state/local-state.js';
import { openOrOwn } from '../../../lib/github-state/own-part.js';
import { isPolyrepoMemberRepository, issueIdFromBranch } from '../../../lib/webhook-handlers.js';
import { notePullRequestWebhook } from './pr-webhook-freshness.js';
import { webhookRepositoryRole } from './tracker-config.js';

/** Start it after the GitHub state service. Without local state it does nothing. Returns the stop function. */
export function startPrStateFreshness(note: typeof notePullRequestWebhook = notePullRequestWebhook): () => void {
  /** The version of every known pull request at the last change, by repository. */
  const seen = new Map<string, Map<number, number>>();
  const look = (repository: string): void => {
    const state = gitHubLocalState();
    const open = state && openOrOwn(state, repository);
    if (!open) return;
    const before = seen.get(repository) ?? new Map<number, number>();
    const now = new Map<number, number>();
    const issueIds = new Set<string>();
    let changed = false;
    for (const pr of [...open.value, ...state.finishedPullRequests(repository)?.value ?? []]) {
      now.set(pr.key.number, pr.version);
      if (before.get(pr.key.number) === pr.version) continue;
      changed = true;
      const issueId = pr.fromFork || pr.headBranch === null ? null : issueIdFromBranch(pr.headBranch);
      if (issueId) issueIds.add(issueId);
    }
    seen.set(repository, now);
    if (changed) note(repository, [...issueIds], 'github-state', 'pr-state');
  };
  return gitHubLocalState()?.onChange((repositories) => {
    for (const repository of repositories) {
      const { code, tickets } = webhookRepositoryRole(repository);
      // PAN-8020: a branch of a repository that has only tickets names no issue, unless a member of a polyrepo project is there.
      if (tickets && !code) void isPolyrepoMemberRepository(repository).then((isMember) => { if (isMember) look(repository); });
      else look(repository);
    }
  }) ?? (() => undefined);
}
