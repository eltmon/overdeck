/** PAN-7420: pull requests in the local GitHub state, and a GitHub whose answers are counted. */
import { vi } from 'vitest';

import { setGitHubLocalState, type GitHubLocalState, type LocalPullRequest } from '../../github-state/local-state.js';
import { checkFactsOf, emptyPrFacts, type PrFacts } from '../pr-facts.js';

export const sha = (letter: string) => letter.repeat(40);
export interface Check { name: string; status: string; conclusion: string | null; targetUrl?: string }
export const ran = (name: string, conclusion = 'success', targetUrl?: string): Check => ({ name, status: 'completed', conclusion, ...(targetUrl ? { targetUrl } : {}) });
export const running = (name: string): Check => ({ name, status: 'in_progress', conclusion: null });

export const world = { prs: new Map<number, LocalPullRequest>() };
type Rollup = Parameters<typeof checkFactsOf>[0];

/** As the local state holds it: without the link of a check. */
export function putPr(number: number, checks: Check[], over: Partial<LocalPullRequest> = {}): void {
  world.prs.set(number, {
    key: { host: 'github.com', repository: 'O/R', number }, state: 'open', isDraft: false, title: 'PR', headBranch: `feature/pan-${number}`, fromFork: false,
    headSha: sha('a'), baseBranch: 'main', mergeable: true, reviewDecision: null, checksRead: true, updatedAt: 'u1', checks: 'pending',
    checkRows: checks.map(({ targetUrl: _, ...row }) => row), ...world.prs.get(number) && { updatedAt: world.prs.get(number)!.updatedAt }, ...over,
  } as unknown as LocalPullRequest);
}

/** What `gh pr view` gives now. */
export function gitHubSays(issueId: string, checks: Check[], over: Partial<PrFacts> = {}): PrFacts {
  const number = Number(issueId.split('-')[1]);
  return { ...emptyPrFacts(issueId), exists: true, open: true, number, headSha: world.prs.get(number)?.headSha ?? null, mergeable: true, ...checkFactsOf(checks as Rollup), ...over };
}

export function startWorld(): () => void {
  world.prs.clear();
  const answer = <T>(value: T) => ({ value, confirmedAt: 0, restored: false });
  return setGitHubLocalState({
    openPullRequests: () => answer([...world.prs.values()]), finishedPullRequests: () => answer([]),
    pullRequest: (_: string, number: number) => { const pr = world.prs.get(number); return pr ? answer(pr) : null; }, refresh: vi.fn(),
  } as unknown as GitHubLocalState);
}
