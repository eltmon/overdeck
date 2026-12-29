/**
 * PAN-7396: one followed pull request for the minute sweep, from the local
 * GitHub state. GitHub itself is asked about a PR once, when it is neither open
 * nor among the lately finished ones: it then finished long ago, and stays so
 * until the state shows it open again.
 */
import type { PullRequestKey, PullRequestSnapshot } from '@overdeck/contracts';

import { gitHubLocalState } from '../../../lib/github-state/local-state.js';
import { openOrOwn } from '../../../lib/github-state/own-part.js';
import { listAllPullRequestLinks } from '../../../lib/overdeck/conversation-pull-requests.js';
import { listFollowedPullRequests } from '../../../lib/overdeck/epic-items.js';
import { rowFromLocal } from '../../../lib/overdeck/pr-listing-local.js';
import type { GhPrRow } from '../../../lib/overdeck/pr-listing.js';
import { parsePullRequestRefText } from '../../../lib/epics/pull-request-ref.js';

/** Null: GitHub refused, or has no such PR. `unknown`: nobody could be asked, which is no failure of the repository. */
export type PullRequestRead = GhPrRow | null | 'unknown';

/** How soon a PR the state does not list is asked about again after a read that did not settle it. */
export const UNLISTED_RETRY_MS = 15 * 60_000;
/** Repositories outside the projects that the pulse also asks about, because a followed PR is there. */
export const MAX_FOLLOWED_REPOSITORIES = 20;
const MAX_REMEMBERED = 2_000;

const GITHUB = 'github.com';
const idOf = (key: PullRequestKey): string => `${key.repository}#${key.number}`.toLowerCase();
const finished = (row: GhPrRow): boolean => Boolean(row.mergedAt) || (row.state ?? 'OPEN').toUpperCase() !== 'OPEN';

const unlisted = new Map<string, { at: number; row: GhPrRow | null }>();

export function resetUnlistedPullRequests(): void {
  unlisted.clear();
}

/** Whether the local state has it. The minute sweep then leaves its watch to `pull-request-watch-looks.ts` (PAN-7624). */
export function isHeldLocally(key: PullRequestKey): boolean {
  return key.host === GITHUB && Boolean(gitHubLocalState()?.pullRequest(key.repository, key.number));
}

/** A stored closed PR that the local state does not hold, though it knows all open ones, is still closed (PAN-7420). The own part of a large repository does not prove it (PAN-7902). */
export function staysClosed(key: PullRequestKey, stored: Pick<PullRequestSnapshot, 'state'> | null): boolean {
  if (stored?.state !== 'closed' || key.host !== GITHUB) return false;
  const local = gitHubLocalState();
  // One the state holds is read from there: it may have been opened again, and merged since.
  return Boolean(local?.openPullRequests(key.repository)) && !local?.pullRequest(key.repository, key.number);
}

export async function readFollowedPullRequest(
  key: PullRequestKey,
  readGitHub: (key: PullRequestKey) => Promise<PullRequestRead>,
): Promise<PullRequestRead> {
  const local = gitHubLocalState();
  if (!local || key.host !== GITHUB) return readGitHub(key);
  const id = idOf(key);
  const known = local.pullRequest(key.repository, key.number);
  if (known) {
    unlisted.delete(id);
    return rowFromLocal(key.repository, known.value);
  }
  if (!openOrOwn(local, key.repository) || !local.finishedPullRequests(key.repository)) {
    void local.refresh({ repository: key.repository });
    return 'unknown';
  }
  const last = unlisted.get(id);
  if (last?.row && finished(last.row)) return last.row;
  if (last && Date.now() - last.at < UNLISTED_RETRY_MS) return last.row ?? 'unknown';
  const row = await readGitHub(key);
  if (row === 'unknown') return row;
  // Open by now, though the state does not list it yet.
  if (row && !finished(row)) void local.refresh({ repository: key.repository });
  unlisted.delete(id);
  unlisted.set(id, { at: Date.now(), row });
  if (unlisted.size > MAX_REMEMBERED) unlisted.delete(unlisted.keys().next().value!);
  return row;
}

/** The GitHub PRs that conversations link and epics follow, as far as they are not known to have finished. */
export function followedOpenPullRequests(): PullRequestKey[] {
  const keys: PullRequestKey[] = listAllPullRequestLinks({ state: 'open' })
    .filter((link) => link.host === GITHUB && /\/pull\/\d+$/.test(link.url))
    .map(({ host, repository, number }) => ({ host, repository, number }));
  for (const { ref, snapshot } of listFollowedPullRequests()) {
    if (snapshot && snapshot.state !== 'open') continue;
    const key = parsePullRequestRefText(ref);
    if (key?.forge === 'github' && key.host === GITHUB) keys.push({ host: key.host, repository: key.repository, number: key.number });
  }
  return keys;
}
