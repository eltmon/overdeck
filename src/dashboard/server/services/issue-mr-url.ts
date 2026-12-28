/**
 * The address of an issue's pull or merge request, for its open page. The page
 * asks again every few seconds, so the answer comes from what is already known:
 * the derived issue state, then the local GitHub state (PAN-7396). GitHub is
 * asked only when neither can say, and not again until what is known changes.
 *
 * PAN-7637: after a start the open tabs ask before the local state knows anything.
 * They wait for its first answer, 10 seconds at most, and then look at it again.
 *
 * PAN-7683: nor is GitHub asked while the repository waits for its first turn there. The last answer stands.
 *
 * PAN-7747: what GitHub said, also "there is none", is kept over a restart and stands until the ticket changes.
 */
import { locateIssuePr } from '../../../lib/cloister/pr-facts-preview.js';
import type { KeptAnswers } from '../../../lib/kept-answers.js';
import { hostGitEnv } from '../../../lib/git/folder-git.js';
import { runGh } from '../../../lib/github-quota/run-gh.js';
import { isRepositoryDeferred } from '../../../lib/github-state/deferred.js';
import { createLookAgain } from '../../../lib/github-state/look-again.js';
import { firstAnswer } from '../../../lib/network/first-answer.js';
import { getSharedIssueService } from './issue-service-singleton.js';

/** How long it waits after a request that got no answer. */
export const MR_URL_LOOK_MS = 30 * 60_000;

const looks = createLookAgain(MR_URL_LOOK_MS);

/** What GitHub said: the address, or null for "none". `changedAt`: the ticket's `updatedAt` then, null when no list held it. */
interface Said { url: string | null; changedAt: string | null }
const MARK = 'said';
/** A kept entry ends after a week. One that is still in use is written again after a day. */
const RENEW_MS = 24 * 60 * 60_000;
const said = new Map<string, Said>();
let kept: Pick<KeptAnswers<unknown>, 'get' | 'set'> | null = null;
const keptKey = (issue: string): string => `pull-request-of:${issue}`;

export function keepIssueMrUrls(next: typeof kept): void {
  kept = next;
}

export interface IssueMrUrlDeps {
  derivedUrl?: (issueId: string) => Promise<string | null>;
  /** Null: GitHub knows none. Rejects without an answer. */
  askGitHub?: (issueId: string, workspacePath: string) => Promise<string | null>;
  /** The ticket's `updatedAt`; null while no list holds it. */
  changedAt?: (issueId: string) => string | null;
}

async function derivedUrl(issueId: string): Promise<string | null> {
  const { getDerivedIssueState } = await import('./derived-issue-state.js');
  return (await getDerivedIssueState(issueId)).pr?.url ?? null;
}

async function askGitHub(issueId: string, workspacePath: string): Promise<string | null> {
  const args = ['pr', 'view', `feature/${issueId.toLowerCase()}`, '--json', 'url'];
  try {
    const { stdout } = await runGh(args, { caller: 'ui', cwd: workspacePath, timeout: 0, env: await hostGitEnv(workspacePath), pick: (json) => (json as { url: string }).url });
    return stdout.trim() || null;
  } catch (error) {
    const { stderr, message } = (error ?? {}) as { stderr?: unknown; message?: unknown };
    if (/no pull requests found for branch/i.test(`${String(stderr ?? '')} ${String(message ?? '')}`)) return null;
    throw error;
  }
}

/** The ticket's `updatedAt`, also of an old one that no poll returns; null while it is not held. */
export const changedAtOf = (issueId: string): string | null => getSharedIssueService().issueChangedAt(issueId);

/** What GitHub said, while the ticket is as it was then. One that no list holds at the moment has not changed as far as anybody knows. */
function standing(key: string, changedAt: string | null): Said | null {
  const saved = said.get(key) ? null : kept?.get(keptKey(key), MARK) as { value: Said; at: number } | null | undefined;
  const before = said.get(key) ?? saved?.value;
  if (!before || (changedAt !== null && before.changedAt !== null && before.changedAt !== changedAt)) return null;
  // Asked before the ticket was loaded: the first date that is known is no change.
  const last: Said = before.changedAt === null && changedAt !== null ? { ...before, changedAt } : before;
  said.set(key, last);
  if (last !== before || (saved && Date.now() - saved.at > RENEW_MS)) kept?.set(keptKey(key), MARK, last);
  return last;
}

export async function readIssueMrUrl(issueId: string, workspacePath: string, deps: IssueMrUrlDeps = {}): Promise<string | null> {
  const derived = await (deps.derivedUrl ?? derivedUrl)(issueId).catch(() => null);
  if (derived) return derived;
  const key = issueId.toUpperCase();
  let located = locateIssuePr(issueId);
  const first = located?.kind === 'unknown' ? firstAnswer('api.github.com') : null;
  if (first) {
    if (!(await first).came) return standing(key, null)?.url ?? null;
    located = locateIssuePr(issueId);
  }
  if (located?.kind === 'found') return `https://github.com/${located.repository}/pull/${located.pr.key.number}`;
  const changedAt = (deps.changedAt ?? changedAtOf)(issueId);
  const last = standing(key, changedAt);
  if (last) return last.url;
  if (located?.kind === 'unknown' && isRepositoryDeferred(located.repository)) return standing(key, null)?.url ?? null;
  const known = `${located?.kind ?? 'no-local-state'} ${changedAt}`;
  if (!looks.due(key, known)) return said.get(key)?.url ?? null;
  looks.looked(key, known);
  const url = await (deps.askGitHub ?? askGitHub)(issueId, workspacePath).catch(() => undefined);
  if (url === undefined) return said.get(key)?.url ?? null;
  const now: Said = { url, changedAt };
  said.set(key, now);
  kept?.set(keptKey(key), MARK, now);
  return url;
}

export function resetIssueMrUrlForTests(): void {
  looks.clear();
  said.clear();
  kept = null;
}
