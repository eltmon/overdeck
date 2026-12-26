/**
 * PAN-7123: the close-out gate and the automatic close-out's merge read for a
 * ticket gathered from existing PRs. The forge adapter and `gh` are stubbed;
 * the membership record, the merge set and the review records are real (a temp
 * OVERDECK_HOME and a fresh overdeck.db).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../helpers/overdeck-test-db.js';

type Project = { name: string; path: string; issue_prefix: string; github_repo: string };

const state = vi.hoisted(() => ({
  projects: {} as Record<string, Project>,
  /** What the forge answers per `owner/repo`: a merged PR, nothing, or a failed read. */
  forge: {} as Record<string, { url: string; id: string; headSha: string; mergedAt?: string } | Error | undefined>,
  runGh: vi.fn(),
}));

vi.mock('../../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/projects.js')>()),
  getIssuePrefix: (config: Project) => config.issue_prefix,
  getProjectSync: (key: string) => state.projects[key] ?? null,
  findProjectByPath: () => null,
  listProjectsSync: () => Object.entries(state.projects).map(([key, config]) => ({ key, config })),
  resolveProjectFromIssueSync: (issueId: string) => {
    const entry = Object.entries(state.projects).find(([, config]) => config.issue_prefix === issueId.split('-')[0]!.toUpperCase());
    return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
  },
}));
vi.mock('../../../../src/lib/forge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/forge.js')>()),
  getForgeAdapter: (forge: string) => ({
    forge,
    findMergedArtifact: async (input: { repository?: string }) => {
      const answer = state.forge[input.repository ?? ''];
      if (answer instanceof Error) throw answer;
      return answer ? { forge: 'github', created: false, baseRefName: 'main', isCrossRepository: false, ...answer } : null;
    },
  }),
}));
vi.mock('../../../../src/lib/github-quota/run-gh.js', () => ({ runGh: state.runGh }));
vi.mock('../../../../src/lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/tracker-utils.js')>()),
  resolveGitHubPullRequestRepo: () => ({ owner: 'acme', repo: 'web' }),
}));

const { checkMainVerifyRow, checkReviewRow, checkTestsRow, checkVerificationRow, evaluateDodGate } = await import('../../../../src/lib/lifecycle/dod-gate.js');
const { settleGatheredMainVerify } = await import('../../../../src/lib/lifecycle/dod-gathered.js');
const { dodRowResult } = await import('../../../../src/lib/lifecycle/dod.js');
const { productionAutoCloseOutDeps } = await import('../../../../src/lib/cloister/auto-close-out-deps.js');
const { verificationArtifactPath } = await import('../../../../src/lib/cloister/verification-artifact.js');
const { appendReviewRunRecord } = await import('../../../../src/lib/cloister/review-run-records.js');
const { upsertMergeSet } = await import('../../../../src/lib/merge-set.js');
const { bumpIssuePrTabCacheGeneration } = await import('../../../../src/dashboard/server/services/pr-tab-cache.js');
const { issueMembersPath } = await import('../../../../src/lib/workspace-manager/issue-members.js');

const ISSUE = 'WEB-7';
const WEB_PR = 'https://github.com/acme/web/pull/2';
const API_PR = 'https://github.com/acme/api/pull/5';
const MERGE_COMMIT = 'e'.repeat(40);
const ctx = { issueId: ISSUE, projectPath: '/p/web', github: { owner: 'acme', repo: 'web', number: 7 } };

let root: string;
let odb: OverdeckTestDb;

function member(key: string, branch: string | null, number: number, url: string) {
  return {
    key, repository: `github:acme/${key}`, defaultBranch: 'main', baseSha: 'c'.repeat(40), targetBranch: 'main', state: 'ready',
    ...(branch ? { branch, adopted: { number, url, headSha: 'a'.repeat(40), adoptedAt: '2026-12-23T10:00:00Z' } } : {}),
  };
}

/** `homeBranch: null` is a home Overdeck built on feature/web-7, with an adopted second member. */
function seed(homeBranch: string | null = 'my-web-change', apiBranch: string | null = 'my-api-change'): void {
  mkdirSync(dirname(issueMembersPath(ISSUE)), { recursive: true });
  writeFileSync(issueMembersPath(ISSUE), JSON.stringify({
    version: 1, issue: ISSUE, home: 'web',
    members: [member('web', homeBranch, 2, WEB_PR), member('api', apiBranch, 5, API_PR)],
  }));
  const row = (repoKey: string, branch: string | null, artifactUrl: string, mergeOrder: number) => ({
    repoKey, repoPath: state.projects[repoKey]!.path, forge: 'github' as const, sourceBranch: branch ?? 'feature/web-7', targetBranch: 'main',
    artifactUrl, artifactId: artifactUrl.split('/').pop(), repoReview: 'pending' as const, repoTests: 'pending' as const,
    rebaseStatus: 'pending' as const, repoVerification: 'pending' as const, repoMerge: 'pending' as const, mergeOrder, required: true,
  });
  const now = new Date().toISOString();
  upsertMergeSet({
    issueId: ISSUE, projectKey: 'web', projectPath: state.projects.web!.path, workspaceType: 'monorepo', layout: 'members',
    status: 'draft', createdAt: now, updatedAt: now, repos: [row('web', homeBranch, WEB_PR, 0), row('api', apiBranch, API_PR, 1)],
  });
}

function mergeBoth(): void {
  state.forge['acme/web'] = { url: WEB_PR, id: '2', headSha: 'a'.repeat(40), mergedAt: '2026-12-23T12:00:00Z' };
  state.forge['acme/api'] = { url: API_PR, id: '5', headSha: 'b'.repeat(40), mergedAt: '2026-12-23T11:00:00Z' };
}

/** The real rows 1-3 over an approved, green home PR or none; every other row passes. */
async function gate(homePr: 'approved' | 'none' = 'none') {
  const source = {
    readPullRequest: () => (homePr === 'approved' ? { number: 2, reviewDecision: 'APPROVED', statusCheckRollup: [{ name: 'test', conclusion: 'SUCCESS' }] } as never : null),
    readVerification: () => null,
  };
  const pass = (id: Parameters<typeof dodRowResult>[0]) => dodRowResult(id, 'pass', `${id} ok`);
  const result = await evaluateDodGate(ctx, { acceptedBy: 'test' }, {
    review: (id, settlement, landing) => checkReviewRow(id, source, settlement, landing),
    tests: (id, settlement, landing) => checkTestsRow(id, source, settlement, landing),
    verification: (id, settlement, landing) => checkVerificationRow(id, source, settlement, landing),
    merged: () => pass('merged'),
    postMerge: () => pass('post-merge'),
    mainVerify: () => dodRowResult('main-verify', 'skip', 'no CI'),
    ship: () => pass('ship'),
    deploy: () => pass('deploy'),
    trackerClosed: () => false,
    openEpic: () => false,
    now: () => '2026-12-23T13:00:00Z',
  });
  return { passed: result.passed, misses: result.misses, rows: result.rows.slice(0, 3) };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dod-gathered-'));
  odb = setupOverdeckTestDb();
  bumpIssuePrTabCacheGeneration(ISSUE); // the PR read is cached per process
  state.projects = {
    web: { name: 'web', path: join(root, 'web'), issue_prefix: 'WEB', github_repo: 'acme/web' },
    api: { name: 'api', path: join(root, 'api'), issue_prefix: 'API', github_repo: 'acme/api' },
  };
  state.forge = {};
  state.runGh.mockReset().mockImplementation(async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') {
      return { stdout: JSON.stringify({ number: Number(args[2]), state: 'MERGED', mergedAt: '2026-12-23T12:00:00Z', mergeCommit: { oid: MERGE_COMMIT } }) };
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  });
});

afterEach(() => {
  teardownOverdeckTestDb(odb);
  rmSync(root, { recursive: true, force: true });
});

describe('DoD rows 1-3 of a gathered ticket (PAN-7123)', () => {
  it('settle when every member PR is merged, and never read as a normal pass', async () => {
    seed();
    mergeBoth();
    const { passed, rows } = await gate('approved');
    expect(passed).toBe(true);
    for (const row of rows) {
      expect(row.status).toBe('skip');
      expect(row.observed).toContain('merged by your team; Overdeck ran no review or tests');
      expect(row.observed).toContain('2 of 2');
    }
  });

  it.each([
    ['is open or closed unmerged', undefined, 'api has no merged PR'],
    ['cannot be read', new Error('forge is down'), 'forge is down'],
  ])('all miss when one member PR %s, even with the home PR approved and green', async (_what, answer, text) => {
    seed();
    mergeBoth();
    state.forge['acme/api'] = answer;
    const { misses, rows } = await gate('approved');
    expect(misses).toEqual(['review', 'tests', 'verification']);
    for (const row of rows) expect(row.observed).toContain(text);
    if (!answer) expect(rows[0]!.observed).toContain(API_PR);
  });

  it('all miss when the membership record cannot be read', async () => {
    seed();
    mergeBoth();
    writeFileSync(issueMembersPath(ISSUE), '{ not json');
    const { misses } = await gate('approved');
    expect(misses).toEqual(['review', 'tests', 'verification']);
  });

  it('stay the ordinary rows for an issue without a record', async () => {
    mergeBoth();
    const { misses, rows } = await gate();
    expect(misses).toEqual(['review', 'tests', 'verification']);
    expect(rows[0]!.observed).toBe('no pull request found on the forge for this issue');
    expect(rows[2]!.observed).toBe('no verification artifact in the workspace');
  });

  it.each([
    ['a spanning issue Overdeck built', null, null],
    ['a mixed issue: Overdeck built the home, a second PR was adopted', null, 'my-api-change'],
  ])('stay the ordinary rows for %s', async (_what, home, api) => {
    seed(home, api);
    mergeBoth();
    expect((await gate()).misses).toEqual(['review', 'tests', 'verification']);
  });

  it('miss while the newest Overdeck review requests changes, and name a review that approved', async () => {
    seed();
    mergeBoth();
    appendReviewRunRecord({ issueId: ISSUE, runId: 'r1', kind: 'verdict', verdict: 'CHANGES_REQUESTED', source: 'verdict-route' });
    const refused = await gate('approved');
    expect(refused.misses).toEqual(['review', 'tests', 'verification']);
    expect(refused.rows[0]!.observed).toBe('the newest Overdeck review requested changes');

    appendReviewRunRecord({ issueId: ISSUE, runId: 'r2', kind: 'verdict', verdict: 'APPROVED', source: 'verdict-route' });
    const approved = await gate();
    expect(approved.misses).toEqual([]);
    expect(approved.rows[0]!.observed).toContain('merged by your team; Overdeck ran only its review, which passed');
  });

  it.each([['failed', false], ['passed', true]] as const)('follow a %s Overdeck verification', async (outcome, settles) => {
    seed();
    mergeBoth();
    const workspace = join(state.projects.web!.path, 'workspaces', 'feature-web-7');
    const path = verificationArtifactPath(workspace);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ issueId: ISSUE, ranAt: '2026-12-23T10:00:00Z', outcome, gates: [] }));
    const { passed, rows } = await gate();
    expect(passed).toBe(settles);
    expect(rows[2]!.observed).toContain(settles ? 'Overdeck ran only its verification, which passed' : 'the Overdeck verification failed');
  });
});

describe('DoD row 6 of a gathered ticket (PAN-7123)', () => {
  const HEAD = 'a'.repeat(40);
  const gathered = { merged: true, observed: '', targetBranch: 'main', homeHead: HEAD };
  const zero = JSON.stringify({ total_count: 0 });
  const failure = (stderr: string) => Object.assign(new Error(`Command failed: gh api\n${stderr}`), { stderr });
  const notProtected = failure('gh: Branch not protected (HTTP 404)');
  const ACTIONS = '/actions/runs?per_page=1';
  const PROTECTION = '/branches/main/protection/required_status_checks';

  /** Row 6 against a repository without CI, except for `answers` per path suffix. */
  const row6 = async (answers: Record<string, string | Error> = {}, landing: typeof gathered | null = gathered, required: string[] = []) => {
    state.runGh.mockImplementation(async ([, path]: string[]) => {
      const key = Object.keys(answers).find((suffix) => path!.endsWith(suffix));
      const answer = key ? answers[key]! : path!.endsWith(PROTECTION) ? notProtected : zero;
      if (answer instanceof Error) throw answer;
      return { stdout: answer };
    });
    const none = { total: 0, names: [], successful: [], failed: [], pending: [] };
    const deps = { readRequiredChecks: async () => required, readCheckRuns: async () => none, readContainingDefaultBranchCommits: async () => [] };
    return settleGatheredMainVerify(ctx, MERGE_COMMIT, landing, await checkMainVerifyRow(ctx, MERGE_COMMIT, deps), deps);
  };

  it('is skipped when GitHub answers that the home repository has no CI', async () => {
    const row = await row6();
    expect(row.status).toBe('skip');
    expect(row.observed).toContain('nothing was verified on main');
  });

  it.each([
    ['Actions runs', ACTIONS],
    ['check runs on the merge commit', `/commits/${MERGE_COMMIT}/check-runs`],
    ['commit statuses on the merge commit', `/commits/${MERGE_COMMIT}/status`],
    ['check runs on main', '/commits/main/check-runs'],
    ['branch protection', PROTECTION],
  ])('still misses when GitHub fails to answer, or answers nonsense, about %s', async (_what, path) => {
    for (const answer of [failure('gh: Server Error (HTTP 502)'), failure('gh: Not Found (HTTP 404)'), '{}', 'not json']) {
      const row = await row6({ [path]: answer });
      expect(row.status).toBe('miss');
      expect(row.observed).toContain('cannot tell whether the home repository has CI');
    }
  });

  it.each([
    ['Actions runs on some other commit', { [ACTIONS]: '{"total_count":12}' }],
    ['a check run on the PR only', { [`/commits/${HEAD}/check-runs`]: '{"total_count":1}' }],
    ['a commit status on the PR only', { [`/commits/${HEAD}/status`]: '{"total_count":1}' }],
    ['a commit status on main only', { '/commits/main/status': '{"total_count":1}' }],
    ['a required check that never ran', { [PROTECTION]: '{"contexts":["test"]}' }],
  ])('still misses when CI exists but not on the merge commit: %s', async (_what, answers) => {
    expect((await row6(answers)).status).toBe('miss');
  });

  it.each([
    ['the project names a required check', gathered, ['test']],
    ['a member is not merged', { ...gathered, merged: false }, []],
    ['the issue is ordinary', null, []],
  ])('still misses when %s, without asking GitHub', async (_what, landing, required) => {
    expect((await row6({}, landing, required)).status).toBe('miss');
    expect(state.runGh).not.toHaveBeenCalled();
  });
});

describe('automatic close-out merge read (PAN-7123)', () => {
  const readMerge = () => productionAutoCloseOutDeps().readMerge(ISSUE);

  it("takes the last member's merge time and the adopted home PR's merge commit", async () => {
    seed();
    mergeBoth();
    state.forge['acme/api'] = { ...(state.forge['acme/api'] as object), mergedAt: '2026-12-23T12:30:00Z' } as never;
    expect(await readMerge()).toEqual({ mergedAt: '2026-12-23T12:30:00.000Z', mergeCommit: MERGE_COMMIT });
    expect(state.runGh.mock.calls.map(([args]) => args.slice(0, 5))).toEqual([['pr', 'view', '2', '--repo', 'acme/web']]);
  });

  it('names the member it waits for', async () => {
    seed();
    mergeBoth();
    state.forge['acme/api'] = undefined;
    expect(await readMerge()).toMatchObject({ waitingOn: expect.stringContaining('1 of 2 member PRs merged') });
  });

  it('never starts the clock when a member has no merge time', async () => {
    seed();
    mergeBoth();
    delete (state.forge['acme/api'] as { mergedAt?: string }).mergedAt;
    expect(await readMerge()).toMatchObject({ waitingOn: expect.stringContaining('merge time') });
  });

  it('says why when the PR read fails', async () => {
    seed();
    mergeBoth();
    state.runGh.mockRejectedValue(new Error('HTTP 502'));
    expect(await readMerge()).toMatchObject({ waitingOn: expect.stringContaining('HTTP 502') });
  });
});
