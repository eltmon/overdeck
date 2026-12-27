/**
 * The address of an issue's pull or merge request, for its open page. The page
 * asks again every few seconds, so the answer comes from what is already known:
 * the derived issue state, then the local GitHub state (PAN-7396). GitHub is
 * asked only when neither can say, and not again until what is known changes.
 *
 * PAN-7637: after a start the open tabs ask before the local state knows anything.
 * They wait for its first answer, 10 seconds at most, and then look at it again.
 */
import { locateIssuePr } from '../../../lib/cloister/pr-facts-preview.js';
import { hostGitEnv } from '../../../lib/git/folder-git.js';
import { runGh } from '../../../lib/github-quota/run-gh.js';
import { createLookAgain } from '../../../lib/github-state/look-again.js';
import { firstAnswer } from '../../../lib/network/first-answer.js';

/** How long an answer of GitHub stands while nothing changes. */
export const MR_URL_LOOK_MS = 30 * 60_000;

const looks = createLookAgain(MR_URL_LOOK_MS);
const answers = new Map<string, string | null>();

export interface IssueMrUrlDeps {
  derivedUrl?: (issueId: string) => Promise<string | null>;
  askGitHub?: (issueId: string, workspacePath: string) => Promise<string | null>;
}

async function derivedUrl(issueId: string): Promise<string | null> {
  const { getDerivedIssueState } = await import('./derived-issue-state.js');
  return (await getDerivedIssueState(issueId)).pr?.url ?? null;
}

async function askGitHub(issueId: string, workspacePath: string): Promise<string | null> {
  const args = ['pr', 'view', `feature/${issueId.toLowerCase()}`, '--json', 'url'];
  const { stdout } = await runGh(args, { caller: 'ui', cwd: workspacePath, timeout: 0, env: await hostGitEnv(workspacePath), pick: (json) => (json as { url: string }).url });
  return stdout.trim() || null;
}

export async function readIssueMrUrl(issueId: string, workspacePath: string, deps: IssueMrUrlDeps = {}): Promise<string | null> {
  const derived = await (deps.derivedUrl ?? derivedUrl)(issueId).catch(() => null);
  if (derived) return derived;
  const key = issueId.toUpperCase();
  let located = locateIssuePr(issueId);
  const first = located?.kind === 'unknown' ? firstAnswer('api.github.com') : null;
  if (first) {
    if (!(await first).came) return answers.get(key) ?? null;
    located = locateIssuePr(issueId);
  }
  if (located?.kind === 'found') return `https://github.com/${located.repository}/pull/${located.pr.key.number}`;
  const known = located?.kind ?? 'no-local-state';
  if (!looks.due(key, known)) return answers.get(key) ?? null;
  const url = await (deps.askGitHub ?? askGitHub)(issueId, workspacePath).catch(() => null);
  looks.looked(key, known);
  if (url) answers.set(key, url);
  else answers.delete(key);
  return url;
}

export function resetIssueMrUrlForTests(): void {
  looks.clear();
  answers.clear();
}
