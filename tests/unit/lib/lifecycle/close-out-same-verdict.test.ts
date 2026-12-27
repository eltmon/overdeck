/**
 * PAN-7465: the gate and the holds say the same of an issue whether they read for themselves or judge the facts of one
 * question. GitHub is made up and answers both ways from the same data.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { GhPick } from '../../../../src/lib/github-quota/gh-pick.js';
import { gh, graphql, newHub, SLUG, type Hub, type HubPr } from '../../../integration/close-out-world.js';

const state = vi.hoisted(() => ({ hub: null as never as Hub, contained: { mergedWorkRefs: [] as string[], unmergedRefs: [] as string[], pointerRefs: [] as string[], mergedWorkHeads: [] as Array<{ ref: string; head: string }> }, later: [] as string[], adopted: null as number | null }));
vi.mock('../../../../src/lib/github-quota/run-gh.js', () => ({ runGh: async (args: string[], options?: { pick?: GhPick }) => ({ stdout: gh(state.hub, args, options?.pick) }) }));
// The read of before asks the configured tracker whether the issue is an open epic.
vi.mock('../../../../src/lib/config.js', async (original) => ({ ...(await original<object>()), loadConfigSync: () => ({ trackers: { primary: 'github', github: { owner: 'acme', repo: 'web' } } }) }));
const tracker = { getIssue: () => { state.hub.requests.push('GET issue'); return Effect.succeed({ state: state.hub.issue.state.toLowerCase(), labels: state.hub.issue.labels, title: 'x' }); } };
vi.mock('../../../../src/lib/tracker/factory.js', async (original) => ({ ...(await original<object>()), createTracker: () => tracker, createTrackerFromConfig: () => tracker }));
vi.mock('../../../../src/lib/github-app-installations.js', async (original) => ({ ...(await original<object>()), appCoversRepo: async () => false }));
vi.mock('../../../../src/lib/tracker-utils.js', async (original) => ({
  ...(await original<object>()), resolveTrackerType: () => 'github', resolveGitHubIssue: () => ({ isGitHub: true, owner: 'acme', repo: 'web', number: 7 }), resolveGitHubPullRequestRepo: () => ({ owner: 'acme', repo: 'web' }),
}));
vi.mock('../../../../src/lib/project-repos.js', async (original) => ({ ...(await original<object>()), resolveProjectReposForIssue: () => [{ repoKey: 'web', repoPath: '/nowhere', forge: 'github', sourceBranch: 'feature/web-7', targetBranch: 'main', required: true }] }));
vi.mock('../../../../src/lib/workspace-manager/issue-members.js', async (original) => ({ ...(await original<object>()), hasRegisteredMembers: () => false, adoptedHomePullRequest: () => state.adopted, reviewBranchFor: () => (state.adopted === null ? 'feature/web-7' : 'their-branch') }));
vi.mock('../../../../src/lib/pipeline-membership-gather.js', async (original) => ({ ...(await original<object>()), gatherIssueBranchContainment: async () => state.contained }));
vi.mock('../../../../src/lib/lifecycle/dod-gathered.js', async (original) => ({ ...(await original<object>()), readGatheredLanding: async () => null }));
vi.mock('../../../../src/lib/lifecycle/dod-deploy-probe.js', async (original) => ({ ...(await original<object>()), readHealthWithRetry: async () => ({ repoRoot: '/somewhere/else', buildCommit: 'a'.repeat(40) }) }));
vi.mock('../../../../src/lib/agents.js', async (original) => ({ ...(await original<object>()), listRunningAgents: () => Effect.succeed([]) }));

const { Effect } = await import('effect');
const { defaultMainVerifyRowDeps, evaluateDodGate } = await import('../../../../src/lib/lifecycle/dod-gate.js');
const { gateDepsOf, holdDepsOf, oneQuestionAnswers, readFactsOf } = await import('../../../../src/lib/lifecycle/close-out-gate.js');
const { readCloseOutHolds } = await import('../../../../src/lib/lifecycle/close-out-holds.js');
const { verifyBranchMergedImpl } = await import('../../../../src/lib/lifecycle/verify-merged.js');
const { resetIssueClosedCacheForTests } = await import('../../../../src/lib/cloister/issue-closed.js') as { resetIssueClosedCacheForTests?: () => void };

const at = (hour: number) => `2026-12-26T${String(hour).padStart(2, '0')}:00:00Z`;
let sequence = 7;
/** Each comparison has an issue id of its own, because the reads of before keep some answers by id. */
const context = () => ({ issueId: `WEB-${sequence}`, projectPath: '/nowhere', projectName: 'web', github: { owner: 'acme', repo: 'web', number: 7 } });
const ask = async (query: string, variables: Record<string, unknown>) => { const { data, errors = [] } = graphql(state.hub, query, variables); return { data, errors: errors as never[] }; };

beforeEach(() => {
  resetIssueClosedCacheForTests?.();
  state.hub = newHub();
  state.contained = { mergedWorkRefs: [], unmergedRefs: [], pointerRefs: [], mergedWorkHeads: [] };
  state.later = [];
  state.adopted = null;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  defaultMainVerifyRowDeps.readContainingDefaultBranchCommits = async () => state.later;
  defaultMainVerifyRowDeps.confirmMainProvenance = async () => true;
});

const own = (over: Partial<HubPr>) => Object.assign(state.hub.prs[0]!, over);
const MERGE = 'm'.repeat(40);
const LATER = ['1'.repeat(40), '2'.repeat(40), '3'.repeat(40)];
const green = [{ name: 'test', conclusion: 'SUCCESS' }];

describe('the verdict of both ways (PAN-7465)', () => {
  it.each<[string, () => void, { misses: string[]; holds: string[] }]>([
    ['merged, with a green main', () => { state.hub.runs[MERGE] = green; }, { misses: [], holds: [] }],
    ['closed before, without the label', () => { state.hub.runs[MERGE] = green; Object.assign(state.hub.issue, { state: 'CLOSED', closedAt: at(12) }); }, { misses: [], holds: [] }],
    ['a merge commit without its check, and a green one after it', () => { state.later = LATER; state.hub.runs[LATER[1]!] = green; }, { misses: [], holds: [] }],
    ['a red merge commit, and a green one after it', () => { state.hub.runs[MERGE] = [{ name: 'test', conclusion: 'FAILURE' }]; state.later = LATER; state.hub.runs[LATER[1]!] = green; }, { misses: [], holds: [] }],
    ['a red merge commit, and nothing green after it', () => { state.hub.runs[MERGE] = [{ name: 'test', conclusion: 'FAILURE' }]; state.later = LATER; state.hub.runs[LATER[0]!] = [{ name: 'test', conclusion: null }]; }, { misses: ['main-verify', 'verification'], holds: [] }],
    ['no branch protection', () => { state.hub.required = null; state.hub.runs[MERGE] = [...green, { name: 'lint', conclusion: 'SKIPPED' }]; }, { misses: [], holds: [] }],
    ['red checks and no approval', () => { state.hub.runs[MERGE] = green; own({ decision: null, checks: [{ name: 'test', conclusion: 'FAILURE' }] }); }, { misses: ['review', 'tests'], holds: [] }],
    ['changes requested', () => { state.hub.runs[MERGE] = green; own({ decision: 'CHANGES_REQUESTED' }); }, { misses: ['review'], holds: [] }],
    ['reopened after the merge', () => { state.hub.runs[MERGE] = green; state.hub.issue.reopened = [at(15)]; }, { misses: [], holds: ['reopened'] }],
    ['only a part of the issue', () => { state.hub.runs[MERGE] = green; own({ body: 'Part of #7', closes: false }); }, { misses: [], holds: ['partial'] }],
    ['closed out before, and nothing merged since', () => { state.hub.runs[MERGE] = green; state.hub.issue.labeled.push(['closed-out', at(14)]); }, { misses: [], holds: ['partial'] }],
    ['a second pull request that is open', () => { state.hub.runs[MERGE] = green; state.hub.prs.push({ number: 3, branch: 'feature/web-7-part-2', state: 'OPEN', head: 'p'.repeat(40), body: 'Part of #7' }); state.hub.branches = { 'feature/web-7-part-2': 'p'.repeat(40) }; }, { misses: [], holds: ['open-pr'] }],
    ['more than 100 other open pull requests, and one of the issue among them', () => {
      state.hub.runs[MERGE] = green;
      state.hub.prs.push(...Array.from({ length: 105 }, (_, index): HubPr => ({ number: 300 + index, branch: `other-${index}`, state: 'OPEN', head: 'o'.repeat(40) })), { number: 500, branch: 'feature/web-7-part-2', state: 'OPEN', head: 'o'.repeat(40), body: 'Part of #7' });
    }, { misses: [], holds: ['open-pr'] }],
    ['a pushed branch with work that is not merged', () => { state.hub.runs[MERGE] = green; state.hub.branches = { 'feature/web-7': 'h'.repeat(40), 'feature/web-7-more': 'q'.repeat(40) }; }, { misses: [], holds: ['open-branch'] }],
    ['a pull request of a fork on the same branch name', () => { state.hub.runs[MERGE] = green; state.hub.prs.unshift({ number: 9, branch: 'feature/web-7', state: 'OPEN', head: 'f'.repeat(40), fork: true, decision: null }); }, { misses: [], holds: [] }],
    ['a strike', () => { state.hub.runs[MERGE] = green; own({ branch: 'strike/web-7', decision: null }); state.contained = { ...state.contained, mergedWorkRefs: ['web:strike/web-7'], mergedWorkHeads: [{ ref: 'web:strike/web-7', head: 'h' }] }; }, { misses: ['review'], holds: [] }],
    ['an adopted pull request', () => { state.hub.runs[MERGE] = green; state.adopted = 2; own({ branch: 'their-branch', body: 'mine' }); }, { misses: [], holds: [] }],
    ['closed by the pull request of another issue', () => { state.hub.runs[MERGE] = green; own({ branch: 'feature/web-6' }); }, { misses: ['merged', 'review', 'tests', 'verification'], holds: [] }],
    ['no pull request at all', () => { state.hub.prs = []; }, { misses: ['merged', 'review', 'tests', 'verification'], holds: ['partial'] }],
    ['an open epic', () => { state.hub.runs[MERGE] = green; state.hub.issue.labels.push('epic'); }, { misses: ['merged'], holds: [] }],
  ])('%s', async (_, arrange, expected) => {
    arrange();
    sequence += 1;
    const ctx = context();
    for (const pr of state.hub.prs) pr.branch = pr.branch.replace('web-7', `web-${sequence}`);
    state.hub.branches = Object.fromEntries(Object.entries(state.hub.branches).map(([name, sha]) => [name.replace('web-7', `web-${sequence}`), sha]));
    expect(oneQuestionAnswers(ctx)).toBe(true);

    // There is no checkout here: what git would say comes from the same data.
    const listRemoteBranches = async () => { state.hub.requests.push('git ls-remote'); return Object.entries(state.hub.branches).map(([name, sha]) => `${sha}\trefs/heads/${name}`).join('\n'); };
    const contentIsMerged = async () => false;
    const facts = await readFactsOf(ctx as never, ask);
    const now = { gate: await evaluateDodGate(ctx, {}, gateDepsOf(facts, { ask })), holds: await readCloseOutHolds(ctx, { ...holdDepsOf(facts, ctx), contentIsMerged }) };
    const asked = state.hub.requests.splice(0);
    const before = { gate: await evaluateDodGate(ctx, { verifyMerged: verifyBranchMergedImpl }), holds: await readCloseOutHolds(ctx, { listRemoteBranches, contentIsMerged }) };

    expect(now.gate.rows).toEqual(before.gate.rows);
    expect(now.holds).toEqual(before.holds);
    expect({ misses: [...now.gate.misses].sort(), holds: now.holds.map(({ kind }) => kind) }).toEqual(expected);
    expect(asked.length).toBeLessThan(state.hub.requests.length);
  });

  it.each<[string, () => void, string[]]>([
    ['has no approval', () => { own({ decision: null }); }, ['review']],
    ['is an epic, and a part of it merged', () => { state.hub.issue.labels.push('epic'); }, ['merged']],
    ['passes everything', () => {}, []],
  ])('of a closed issue that %s is that of an open one for the automatic close-out, and milder for a person (PAN-7611)', async (_, arrange, misses) => {
    arrange();
    sequence += 1;
    own({ branch: `feature/web-${sequence}` });
    state.hub.runs[MERGE] = green;
    Object.assign(state.hub.issue, { state: 'CLOSED', closedAt: at(12), closedBy: 2 });
    const ctx = context();
    const facts = await readFactsOf(ctx as never, ask);
    const strict = await evaluateDodGate(ctx, {}, gateDepsOf(facts, { ask, asOpen: true }));
    expect(strict.misses).toEqual(misses);
    expect(strict.rows.find(({ id }) => id === 'post-merge')?.observed).toContain('verifying_on_main');
    expect((await evaluateDodGate(ctx, {}, gateDepsOf(facts, { ask }))).misses).toEqual([]);
  });

  it.each(['issue', 'b0', 'main', 'open'])('is no better when GitHub does not answer for %s', async (part) => {
    state.hub.fails.add(part);
    sequence += 1;
    const ctx = context();
    own({ branch: `feature/web-${sequence}` });
    state.hub.runs[MERGE] = green;
    const facts = await readFactsOf(ctx as never, ask);
    const contentIsMerged = async () => false;
    const now = { gate: await evaluateDodGate(ctx, {}, gateDepsOf(facts, { ask })), holds: await readCloseOutHolds(ctx, { ...holdDepsOf(facts, ctx), contentIsMerged }) };
    const before = { gate: await evaluateDodGate(ctx, { verifyMerged: verifyBranchMergedImpl }), holds: await readCloseOutHolds(ctx, { listRemoteBranches: async () => '', contentIsMerged }) };
    const kinds = (verdict: typeof now) => ({ rows: verdict.gate.rows.map(({ id, status }) => `${id} ${status}`), holds: verdict.holds.map(({ kind }) => kind) });
    expect(kinds(now)).toEqual(kinds(before));
  }, 20_000);
});
