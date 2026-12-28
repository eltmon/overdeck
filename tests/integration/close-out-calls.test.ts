/**
 * PAN-7465: what a whole close-out asks GitHub, counted where a request leaves: at `fetch` and at `gh`. Real git (a bare
 * remote, a clone, the issue's worktree) and the real patrol, gate, teardown and write; GitHub itself is made up.
 */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GhPick } from '../../src/lib/github-quota/gh-pick.js';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../helpers/overdeck-test-db.js';
import { gh, graphql, newHub, type Hub } from './close-out-world.js';

const execFileAsync = promisify(execFile);
/** As `github-door.ts` asks it, with the lane of the Deacon. */
async function classNow(): Promise<string> {
  const [{ classOfGitHubCall }, { currentGitHubEvent }, { currentGitHubCaller }, { currentNetworkLane }] = await Promise.all([
    import('../../src/lib/github-quota/budget.js'), import('../../src/lib/github-quota/event.js'), import('../../src/lib/github-quota/caller-context.js'), import('../../src/lib/network/network-call.js'),
  ]);
  return classOfGitHubCall(currentGitHubCaller(), false, currentNetworkLane() ?? 'background', currentGitHubEvent() !== null);
}
const state = vi.hoisted(() => ({ hubs: new Map<string, Hub>(), path: '', order: [] as string[], /** What the dashboard calls the issues, for the clean-up. */ known: 'closed', /** Live sessions, and what was told and stopped. */ sessions: new Set<string>(), told: [] as string[], stopped: [] as string[], /** What the budget calls each question of `gh`. */ classes: [] as string[], docker: null as object | null }));
const hubOf = (number: number | string): Hub => state.hubs.get(String(number))!;
/** Which issue a request is about: its number, or its name in a branch or a text. */
const numberIn = (text: string): string => [...state.hubs.keys()].find((number) => new RegExp(`(?:"number":|web-|/issues/|issue (?:view|close|edit) )${number}\\b`, 'i').test(text)) ?? [...state.hubs.keys()][0]!;

vi.mock('../../src/lib/projects.js', async (importOriginal) => {
  const project = () => ({ name: 'web', path: state.path, issue_prefix: 'WEB', github_repo: 'acme/web' });
  return {
    ...(await importOriginal<object>()), getIssuePrefix: () => 'WEB', getProjectSync: () => project(), findProjectByPath: () => null, listProjectsSync: () => [{ key: 'web', config: project() }],
    resolveProjectFromIssueSync: () => ({ projectKey: 'web', projectName: 'web', projectPath: state.path }),
  };
});
vi.mock('../../src/lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), resolveTrackerType: () => 'github', resolveGitHubPullRequestRepo: () => ({ owner: 'acme', repo: 'web' }),
  resolveGitHubIssue: (id: string) => ({ isGitHub: true, owner: 'acme', repo: 'web', number: Number(id.split('-')[1]) }),
}));
vi.mock('../../src/lib/github-quota/run-gh.js', () => ({ runGh: async (args: string[], options?: { pick?: GhPick }) => { const line = args.join(' '); state.classes.push(await classNow()); state.order.push(`${numberIn(line)} gh ${args.slice(0, 2).join(' ')}`); return { stdout: gh(hubOf(numberIn(line)), args, options?.pick) }; } }));
vi.mock('../../src/lib/github-quota/user-token.js', () => ({ getGhUserToken: async () => 'token', forgetGhUserToken: () => {} }));
vi.mock('../../src/lib/github-app-installations.js', async (importOriginal) => ({ ...(await importOriginal<object>()), appCoversRepo: async () => false }));
vi.mock('../../src/lib/tmux.js', async (importOriginal) => {
  const { Effect } = await import('effect');
  return { ...(await importOriginal<object>()), listSessionNames: () => Effect.succeed([]), sessionExists: () => Effect.succeed(false) };
});
vi.mock('../../src/lib/process-cwd.js', () => ({ pidsWithCwdUnder: async () => [] }));
vi.mock('../../src/lib/checkpoint/checkpoint-manager.js', () => ({ pruneCheckpointRefsForAgents: async () => 0 }));
vi.mock('../../src/lib/terminal-backends/launch.js', async (importOriginal) => ({ ...(await importOriginal<object>()), closeIssuePanes: async () => [] }));
vi.mock('../../src/lib/workspace-manager/docker.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), teardownWorkspaceDockerByName: async () => ({ networkRemoved: true }), stopWorkspaceDocker: async () => ({ steps: [] as string[] }), getContainersReferencingWorkspacePath: async () => [],
}));
vi.mock('../../src/lib/cloister/advisory-followup-patrol.js', () => ({ flushAdvisoryFollowupsBeforeReap: async () => {} }));
vi.mock('../../src/lib/lifecycle/dod-deploy-probe.js', async (importOriginal) => ({ ...(await importOriginal<object>()), readHealthWithRetry: async () => ({ repoRoot: '/somewhere/else', buildCommit: 'a'.repeat(40) }) }));
vi.mock('../../src/lib/lifecycle/handoff-successors.js', () => ({ unfinishedHandoffSuccessors: async () => [], archiveIssueHandoffSuccessors: async () => ({ steps: [], archived: [] }) }));
// The clean-up looks at this computer for what is left: agents, their panes, Docker. A test sees none of the real ones.
vi.mock('../../src/lib/terminal-backends/inventory.js', async (importOriginal) => ({ ...(await importOriginal<object>()), listLiveAgentIds: async () => new Set(state.sessions), listLiveAgentPanes: async () => [] }));
vi.mock('../../src/lib/agents/delivery.js', () => ({ deliverAgentMessage: async (session: string) => { state.told.push(session); return { ok: true }; } }));
vi.mock('../../src/lib/agents/liveness.js', async (importOriginal) => ({ ...(await importOriginal<object>()), idleAgeMs: () => 0 }));
vi.mock('../../src/lib/agents.js', async (importOriginal) => {
  const { Effect } = await import('effect');
  return { ...(await importOriginal<object>()), stopAgent: (id: string) => Effect.sync(() => { state.stopped.push(id); state.sessions.delete(id); }) };
});
vi.mock('../../src/lib/cloister/merged-docker-reconcile.js', async (importOriginal) => ({ ...(await importOriginal<object>()), listFeatureDevnetIssueIds: async () => [] }));
vi.mock('../../src/lib/cloister/closed-issue-residue.js', async (importOriginal) => ({ ...(await importOriginal<object>()), collectClosedIssueResidueSnapshot: async () => ({ docker: state.docker, sessionNames: new Set<string>() }) }));
vi.mock('../../src/lib/cloister/issue-state-index.js', async (importOriginal) => ({ ...(await importOriginal<object>()), readIssueStates: async (ids: string[]) => new Map(ids.filter(Boolean).map((id) => [id, state.known])) }));
vi.mock('../../src/lib/telemetry/pipeline.js', () => ({ capturePipelineStage: () => {}, resolvePipelineTelemetryContext: async () => null }));

const { Effect } = await import('effect');
const { closeOut } = await import('../../src/lib/lifecycle/index.js');
const { flushLedgerWrites } = await import('../../src/lib/github-quota/ledger.js');
const { closeOutWarnings, holdsInOneQuestion } = await import('../../src/lib/lifecycle/close-out-warnings.js');
const { productionAutoCloseOutDeps } = await import('../../src/lib/cloister/auto-close-out-deps.js');
const { __resetAutoCloseOutPatrolForTests, autoCloseOutVerifiedIssues } = await import('../../src/lib/cloister/auto-close-out-patrol.js');

const { clearReapedResidueMemo, reconcileClosedIssueAgents } = await import('../../src/lib/cloister/closed-issue-reaper.js');
const { _resetClosedIssueStopForTests } = await import('../../src/lib/cloister/closed-issue-stop.js');
const { closedOutLately, forgetClosedOut } = await import('../../src/lib/lifecycle/closed-out-lately.js');

let root: string;
let odb: OverdeckTestDb;
/** The Overdeck homes of the tests that are over. */
const removed: string[] = [];
const git = async (cwd: string, ...args: string[]) => (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
const worktree = (number: number) => join(state.path, 'workspaces', `feature-web-${number}`);

/** An issue whose pull request was squashed into main. */
async function addIssue(number: number): Promise<Hub> {
  const branch = `feature/web-${number}`;
  mkdirSync(dirname(worktree(number)), { recursive: true });
  await git(state.path, 'worktree', 'add', '-q', '-b', branch, worktree(number), 'origin/main');
  writeFileSync(join(worktree(number), `change-${number}.txt`), 'change');
  await git(worktree(number), 'add', '.');
  await git(worktree(number), 'commit', '-q', '-m', 'change');
  await git(worktree(number), 'push', '-q', 'origin', branch);
  const head = await git(worktree(number), 'rev-parse', 'HEAD');
  await git(state.path, 'merge', '-q', '--squash', branch);
  await git(state.path, 'commit', '-q', '-m', `change ${number} (#${number + 100})`);
  await git(state.path, 'push', '-q', 'origin', 'HEAD:main');
  const mergeCommit = await git(state.path, 'rev-parse', 'HEAD');
  const hub = newHub({ runs: { [mergeCommit]: [{ name: 'test', conclusion: 'SUCCESS' }] }, branches: { [branch]: head } });
  Object.assign(hub.prs[0]!, { number: number + 100, branch, head, mergeCommit, body: `Closes #${number}` });
  state.hubs.set(String(number), hub);
  return hub;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'close-out-calls-'));
  odb = setupOverdeckTestDb();
  for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' })) vi.stubEnv(name, value);
  state.hubs.clear();
  state.order = [];
  Object.assign(state, { known: 'closed', sessions: new Set<string>(), told: [], stopped: [], classes: [], docker: null });
  for (const number of [7, 8, 9]) forgetClosedOut(`WEB-${number}`);
  clearReapedResidueMemo();
  _resetClosedIssueStopForTests();
  state.path = join(root, 'web');
  mkdirSync(join(root, 'web.git'));
  await git(join(root, 'web.git'), 'init', '--bare', '-q', '-b', 'main');
  await git(root, 'clone', '-q', join(root, 'web.git'), 'web');
  writeFileSync(join(state.path, 'README.md'), 'web');
  writeFileSync(join(state.path, '.gitignore'), 'workspaces/\n');
  await git(state.path, 'add', '.');
  await git(state.path, 'commit', '-q', '-m', 'seed');
  await git(state.path, 'push', '-q', 'origin', 'HEAD:main');
  await git(state.path, 'fetch', '-q');
  vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit) => {
    if (!String(url).endsWith('/graphql')) throw new Error(`nobody answers ${String(url)}`);
    const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
    const number = numberIn(JSON.stringify(variables).replace(/"I-\d+"/, '') + (state.order.at(-1) && query.startsWith('mutation') ? `web-${state.order.at(-1)!.split(' ')[0]}` : ''));
    state.order.push(`${number} ${/^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? 'query'}`);
    return new Response(JSON.stringify(graphql(hubOf(number), query, variables)));
  });
}, 60_000);

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  // The ledger of the requests writes behind the call that it counts, and nobody waits for it before the end (PAN-7705).
  await flushLedgerWrites();
  teardownOverdeckTestDb(odb);
  removed.push(odb.home);
  rmSync(root, { recursive: true, force: true });
});
afterAll(async () => {
  await flushLedgerWrites();
  // Whatever writes there after its test makes the home again, or lets its removal fail.
  expect(removed.filter((home) => existsSync(home))).toEqual([]);
});

const context = (number: number) => ({ issueId: `WEB-${number}`, projectPath: state.path, projectName: 'web', github: { owner: 'acme', repo: 'web', number }, auto: true });
const close = (number: number) => Effect.runPromise(closeOut(context(number), { dodAcceptedBy: 'deacon-lite:auto-close-out' }));
/** The entries about closed issues that the patrol wrote. */
const entries: Array<object | null> = [];
/** One pass of the real patrol over these issues, as after a start that knows them. */
const patrol = (numbers: number[], { delayMinutes, kept, closed }: { delayMinutes: number; kept: object; closed?: { at: string; by: number } }) => {
  __resetAutoCloseOutPatrolForTests();
  return autoCloseOutVerifiedIssues(Date.now(), {
    ...productionAutoCloseOutDeps(), readSettings: async () => ({ auto: true, delayMinutes }), changeMark: undefined, kept: kept as never,
    listCandidates: async () => numbers.map((number) => ({ issueId: `WEB-${number}`, labels: ['verifying-on-main'], ...(closed ? { closed } : {}) })),
    checkDeploy: async () => ({ id: 'deploy', status: 'pass', observed: 'live' }) as never,
    noteOutlook: () => {}, notifyClosed: async () => {}, knowsWaiting: () => true, setClosedTicketEntry: async (_id: string, entry: object | null) => { entries.push(entry); return true; }, announce: (async () => {}) as never,
  } as never);
};
const names = () => state.order.map((entry) => entry.replace(/^\d+ /, ''));

describe('the requests of a close-out (PAN-7465)', () => {
  it('are three for a merged issue with a green main: read, look, write', async () => {
    const hub = await addIssue(7);
    const result = await close(7);
    expect(result.steps.filter((step) => !step.success && !step.skipped)).toEqual([]);
    expect(names()).toEqual(['CloseOut', 'LastLook', 'CloseOut']);
    expect(hub.issue).toMatchObject({ state: 'CLOSED', labels: ['performance', 'closed-out'] });
    expect(hub.issue.comments).toHaveLength(1);
    expect(hub.issue.comments[0]).toContain('| 4 |');
    expect(existsSync(worktree(7))).toBe(false);
  }, 60_000);

  it('change only the labels of an issue that is closed already', async () => {
    const hub = await addIssue(7);
    Object.assign(hub.issue, { state: 'CLOSED', closedAt: '2026-12-26T12:00:00Z' });
    expect((await close(7)).success).toBe(true);
    expect(names()).toEqual(['CloseOut', 'LastLook', 'CloseOut']);
    expect(hub.requests).not.toContain('closeIssue');
    expect(hub.issue).toMatchObject({ closedAt: '2026-12-26T12:00:00Z', comments: [], labels: ['performance', 'closed-out'] });
  }, 60_000);

  it('leave a label closed-out alone that an open issue has already', async () => {
    const hub = await addIssue(7);
    hub.issue.labels.push('closed-out');
    expect((await close(7)).success).toBe(true);
    // The made-up GitHub would hold a label twice that is added again.
    expect(hub.issue).toMatchObject({ state: 'CLOSED', labels: ['performance', 'closed-out'] });
  }, 60_000);

  it('is one when the issue was closed out before', async () => {
    const hub = await addIssue(7);
    await close(7);
    state.order = [];
    expect((await close(7)).steps.map(({ step }) => step)).toContain('close-out:idempotent');
    expect(names()).toEqual(['CloseOut']);
    expect(hub.issue.comments).toHaveLength(1);
  }, 60_000);

  it('are five for an issue that the merged pull request of another issue closes: that one and its checks are read apart', async () => {
    const hub = await addIssue(7);
    await git(state.path, 'worktree', 'remove', '--force', worktree(7));
    await git(state.path, 'branch', '-D', 'feature/web-7');
    await git(state.path, 'push', '-q', 'origin', '--delete', 'feature/web-7');
    const pr = hub.prs[0]!;
    pr.branch = 'feature/web-6';
    hub.branches = {};
    const result = await Effect.runPromise(closeOut(
      { ...context(7), finishingMerge: { mergedAt: pr.mergedAt!, mergeCommit: pr.mergeCommit! }, closedBy: pr.number }, { dodAcceptedBy: 'deacon-lite:auto-close-out' },
    ));
    expect(result.steps.filter((step) => !step.success && !step.skipped)).toEqual([]);
    expect(hub.issue).toMatchObject({ state: 'CLOSED', labels: ['performance', 'closed-out'] });
    expect(names()).toEqual(['CloseOut', 'gh pr view', expect.stringContaining('/check-runs'), 'LastLook', 'CloseOut']);
  }, 60_000);

  it('are four when the repository has no label closed-out yet', async () => {
    const hub = await addIssue(7);
    hub.repositoryLabels = hub.repositoryLabels.filter((label) => label !== 'closed-out');
    expect((await close(7)).success).toBe(true);
    expect(names()).toEqual(['CloseOut', 'LastLook', 'gh api --method', 'CloseOut']);
    expect(hub.issue).toMatchObject({ state: 'CLOSED', labels: ['performance', 'closed-out'] });
  }, 60_000);

  it('are four when the merge commit lacks its check and a later commit has it', async () => {
    const hub = await addIssue(7);
    await git(state.path, 'commit', '-q', '--allow-empty', '-m', 'later');
    await git(state.path, 'push', '-q', 'origin', 'HEAD:main');
    hub.runs = { [await git(state.path, 'rev-parse', 'HEAD')]: [{ name: 'test', conclusion: 'SUCCESS' }] };
    expect((await close(7)).success).toBe(true);
    expect(names()).toHaveLength(4);
    expect(names().slice(-2)).toEqual(['LastLook', 'CloseOut']);
  }, 60_000);

  it.each([
    ['is one for the search when the issue is not due yet', 60, ['CloseOut']],
    ['are three over its whole life when it is due at once', 0, ['CloseOut', 'LastLook', 'CloseOut']],
  ])('of an issue whose merge the patrol does not know yet: %s (PAN-7522)', async (_, delayMinutes, expected) => {
    const pr = (await addIssue(7)).prs[0]!;
    pr.mergedAt = new Date(Date.now() - 60_000).toISOString();
    const kept = new Map<string, unknown>();
    await patrol([7], { delayMinutes, kept: { get: () => undefined, set: (key: string, _mark: string, value: unknown) => { kept.set(key, value); }, delete: () => {}, has: () => true, keys: () => [] } });
    expect(names()).toEqual(expected);
    if (delayMinutes > 0) expect(kept.get('merge:WEB-7')).toEqual({ merge: { mergedAt: pr.mergedAt, mergeCommit: pr.mergeCommit } });
  }, 60_000);

  it('waits as unread when the search for the merge gets no answer (PAN-7522)', async () => {
    (await addIssue(7)).fails.add('CloseOut');
    const kept: string[] = [];
    const actions = await patrol([7], { delayMinutes: 0, kept: { get: () => undefined, set: (key: string) => { kept.push(key); }, delete: () => {}, has: () => true, keys: () => [] } });
    expect(actions).toEqual([expect.stringContaining('waits on DoD row 4 (merged): the pull request could not be read')]);
    expect(kept).toEqual([]);
    expect(existsSync(worktree(7))).toBe(true);
  }, 60_000);

  it('of three issues that are due together come one issue after the other', async () => {
    for (const number of [7, 8, 9]) await addIssue(number);
    const merge = (id: string) => { const pr = hubOf(id.split('-')[1]!).prs[0]!; return { merge: { mergedAt: pr.mergedAt!, mergeCommit: pr.mergeCommit! } }; };
    // The merge was read at an earlier look, before the delay of the close-out began.
    const kept = { get: (key: string) => (key.startsWith('merge:') ? { at: Date.now(), value: merge(key.slice(6)) } : undefined), set: () => {}, delete: () => {}, has: () => true, keys: () => [] };
    const actions = await patrol([7, 8, 9], { delayMinutes: 0, kept });
    expect(actions.filter((line) => line.includes('closed out'))).toHaveLength(3);
    expect(state.order).toEqual([7, 8, 9].flatMap((number) => ['CloseOut', 'LastLook', 'CloseOut'].map((name) => `${number} ${name}`)));
  }, 60_000);
});

describe('an issue that a merge closed (PAN-7611)', () => {
  const nothingKept = { get: () => undefined, set: () => {}, delete: () => {}, has: () => true, keys: () => [] };
  const CLOSED = { at: '2026-12-26T12:00:00Z', by: 150 };
  /** The pull request of another issue closed this one, and its workspace and branch are gone. */
  async function closedIssue(closedBy: number | undefined): Promise<Hub> {
    entries.length = 0;
    const hub = await addIssue(7);
    await git(state.path, 'worktree', 'remove', '--force', worktree(7));
    await git(state.path, 'branch', '-D', 'feature/web-7');
    await git(state.path, 'push', '-q', 'origin', '--delete', 'feature/web-7');
    hub.branches = {};
    hub.prs.push({ ...hub.prs[0]!, number: 150, branch: 'feature/web-6', mergedAt: CLOSED.at });
    Object.assign(hub.issue, { state: 'CLOSED', closedAt: CLOSED.at, closedBy });
    return hub;
  }

  it('gets its record and its labels, and is neither closed nor reopened', async () => {
    const hub = await closedIssue(150);
    expect(await patrol([7], { delayMinutes: 0, kept: nothingKept, closed: CLOSED })).toContain('auto-close-out: closed out WEB-7');
    const written = hub.requests.filter((name) => name === 'closeIssue' || /reopen/i.test(name));
    expect(written).toEqual([]);
    expect(hub.issue).toMatchObject({ state: 'CLOSED', closedAt: CLOSED.at, labels: ['performance', 'closed-out'] });
    expect(hub.issue.comments).toEqual([expect.stringMatching(/^The merge of #150 closed this issue, and the automatic close-out checked it afterwards[^]*\| 8 \|/)]);
    expect(entries).toEqual([]);
  }, 60_000);

  it('stays as it is without an approval, and a person is told; pan close takes it as before', async () => {
    const hub = await closedIssue(150);
    for (const pr of hub.prs) pr.decision = null;
    expect(await patrol([7], { delayMinutes: 0, kept: nothingKept, closed: CLOSED })).toEqual([expect.stringContaining('WEB-7, which #150 closed, is not finished: DoD missed review')]);
    expect(entries).toEqual([expect.objectContaining({ needsYou: true, message: expect.stringContaining('this check did not pass: review. If work is left, reopen it.') })]);
    expect(hub.issue).toMatchObject({ state: 'CLOSED', comments: [], labels: ['merged', 'verifying-on-main', 'performance'] });

    expect((await Effect.runPromise(closeOut({ ...context(7), auto: false }))).success).toBe(true);
    expect(hub.issue).toMatchObject({ comments: [], labels: ['performance', 'closed-out'] });
  }, 60_000);

  it('is not touched when a person has closed it again since it was listed', async () => {
    const hub = await closedIssue(undefined);
    expect(await patrol([7], { delayMinutes: 0, kept: nothingKept, closed: CLOSED })).toEqual(['auto-close-out: WEB-7 waits: GitHub does not confirm that a merge closed it']);
    expect(entries).toEqual([]);
    expect(hub.issue).toMatchObject({ state: 'CLOSED', comments: [], labels: ['merged', 'verifying-on-main', 'performance'] });
  }, 60_000);
});

describe('the clean-up after a close-out (PAN-7527)', () => {
  /** Closes the issue out. Then its folder is there again, as when something held it, and nothing was asked yet. */
  async function closedOutWithResidue(number = 7): Promise<Hub> {
    const hub = await addIssue(number);
    const head = hub.prs[0]!.head;
    expect((await close(number)).success).toBe(true);
    await git(state.path, 'worktree', 'prune');
    await git(state.path, 'worktree', 'add', '-q', '-B', `feature/web-${number}`, worktree(number), head);
    state.order = [];
    return hub;
  }

  it('asks twice whether the issue is closed, before it stops and before it removes anything, and not for the pull request', async () => {
    await closedOutWithResidue();
    expect(closedOutLately('WEB-7')?.pr).toMatchObject({ number: 107, state: 'MERGED' });
    await reconcileClosedIssueAgents();
    expect(names()).toEqual(['gh issue view', 'gh issue view']);
    expect(existsSync(worktree(7))).toBe(false);
    expect(closedOutLately('WEB-7')).toBeNull();

    await closedOutWithResidue(8);
    forgetClosedOut('WEB-8');
    await reconcileClosedIssueAgents();
    expect(names().filter((name) => name === 'gh issue view')).toHaveLength(2);
    expect(names().length).toBeGreaterThanOrEqual(4);
    expect(existsSync(worktree(8))).toBe(false);
  }, 60_000);

  it('later looks at the folder first: files that git ignores keep it, and GitHub is not asked; without them one look a day starts it (PAN-7767)', async () => {
    const HOUR = 60 * 60_000;
    await closedOutWithResidue();
    await execFileAsync('sh', ['-c', 'echo .tmp/ >> .git/info/exclude'], { cwd: state.path });
    mkdirSync(join(worktree(7), '.tmp'));
    writeFileSync(join(worktree(7), '.tmp', 'screen.png'), 'x');
    state.docker = { containers: [], networks: [], volumeProjects: [] };
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() }); // wall-clock-ok: starts the faked clock
    const passAfter = async (ms: number) => {
      vi.setSystemTime(Date.now() + ms); // wall-clock-ok: the faked clock
      Object.assign(state, { order: [], classes: [] });
      await reconcileClosedIssueAgents();
    };
    try {
      await passAfter(0);
      expect(names()).toEqual(['gh issue view']);
      expect(state.classes).toEqual(['work']);
      for (const hours of [7, 7, 7, 7]) {
        await passAfter(hours * HOUR);
        expect(names()).toEqual([]);
      }
      expect(existsSync(worktree(7))).toBe(true);

      rmSync(join(worktree(7), '.tmp'), { recursive: true });
      await passAfter(7 * HOUR);
      // The look, three about the merged pull request, and the live question before the removal.
      expect(names()[0]).toBe('gh issue view');
      expect(names().at(-1)).toBe('gh issue view');
      expect(state.classes[0]).toBe('background');
      expect(new Set(state.classes.slice(1))).toEqual(new Set(['work']));
      expect(existsSync(worktree(7))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  }, 60_000);

  it('stops and removes nothing when the issue was opened again, whether the dashboard knows it or not', async () => {
    const hub = await closedOutWithResidue();
    Object.assign(hub.issue, { state: 'OPEN', closedAt: null });
    state.known = 'open';
    await reconcileClosedIssueAgents();
    expect(names()).toEqual([]);
    state.known = 'closed';
    await reconcileClosedIssueAgents();
    expect(names()).toEqual(['gh issue view']);
    expect(existsSync(worktree(7))).toBe(true);
    expect(await git(state.path, 'branch', '--list', 'feature/web-7')).toContain('feature/web-7');
  }, 60_000);

  it.each([['pushed', true], ['not pushed', false]])('keeps folder and branch with a commit from after the merge: %s', async (_what, isPushed) => {
    await closedOutWithResidue();
    writeFileSync(join(worktree(7), 'late.txt'), 'late');
    await git(worktree(7), 'add', '.');
    await git(worktree(7), 'commit', '-q', '-m', 'late');
    if (isPushed) await git(worktree(7), 'push', '-q', 'origin', 'feature/web-7');
    await reconcileClosedIssueAgents();
    expect(existsSync(join(worktree(7), 'late.txt'))).toBe(true);
    expect(await git(state.path, 'branch', '--list', 'feature/web-7')).toContain('feature/web-7');
    expect(names()).toEqual(['gh issue view']);
  }, 60_000);

  it.each([['opened again', true], ['still closed', false]])('an agent was told that it is stopped in 2 minutes, and then the issue is %s while the dashboard is behind', async (_what, isReopened) => {
    const hub = await closedOutWithResidue();
    state.sessions = new Set(['strike-web-7']);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() }); // wall-clock-ok: starts the faked clock
    try {
      await reconcileClosedIssueAgents();
      expect(state.told).toContain('strike-web-7');
      expect([state.stopped, existsSync(worktree(7))]).toEqual([[], true]);

      if (isReopened) Object.assign(hub.issue, { state: 'OPEN', closedAt: null });
      for (let pass = 0; pass < 4; pass += 1) {
        vi.setSystemTime(Date.now() + 60_000); // wall-clock-ok: the faked clock
        await reconcileClosedIssueAgents();
      }
      expect(state.stopped).toEqual(isReopened ? [] : ['strike-web-7']);
      expect(existsSync(worktree(7))).toBe(isReopened);
    } finally {
      vi.useRealTimers();
    }
  }, 60_000);

  it('removes nothing when the issue is opened again between the two questions', async () => {
    const hub = await closedOutWithResidue();
    hub.after['gh issue view'] = () => { Object.assign(hub.issue, { state: 'OPEN', closedAt: null }); };
    await reconcileClosedIssueAgents();
    expect(names()).toEqual(['gh issue view', 'gh issue view']);
    expect(existsSync(worktree(7))).toBe(true);
  }, 60_000);

  it('gets no note from a close-out that found no merged pull request on the branches of the issue', async () => {
    const hub = await addIssue(7);
    hub.prs[0]!.branch = 'feature/web-6';
    const pr = hub.prs[0]!;
    await Effect.runPromise(closeOut({ ...context(7), finishingMerge: { mergedAt: pr.mergedAt!, mergeCommit: pr.mergeCommit! }, closedBy: pr.number }, { dodAcceptedBy: 'deacon-lite:auto-close-out' }));
    expect(closedOutLately('WEB-7')).toBeNull();
  }, 60_000);

  it('gets no note from a close-out that failed', async () => {
    const hub = await addIssue(7);
    hub.after.CloseOut = () => { hub.issue.labels.push('parked'); };
    expect((await close(7)).success).toBe(false);
    expect(closedOutLately('WEB-7')).toBeNull();
  }, 60_000);
});

describe('pan close (PAN-7522)', () => {
  it('asks one question for its warnings and the close-out, and a new one when the person took more than 30 seconds', async () => {
    const hub = await addIssue(7);
    hub.issue.reopened.push('2026-12-26T18:00:00Z');
    const ctx = context(7);
    const { facts, deps } = await holdsInOneQuestion(ctx);
    const now = await closeOutWarnings(ctx, false, { ...deps, deletedRepositories: async () => [], unfinishedConversations: async () => [] });
    expect(names()).toEqual(['CloseOut']);
    const before = await closeOutWarnings(ctx, false, { deletedRepositories: async () => [], unfinishedConversations: async () => [] });
    expect(now).toEqual(before);
    expect(now).toHaveLength(1);

    state.order = [];
    expect((await Effect.runPromise(closeOut(ctx, { facts: { ...facts!, readAt: Date.now() - 31_000 } }))).success).toBe(true);
    expect(names()).toEqual(['CloseOut', 'LastLook', 'CloseOut']);

    await addIssue(8);
    state.order = [];
    const second = await holdsInOneQuestion(context(8));
    await closeOutWarnings(context(8), false, second.deps);
    expect((await Effect.runPromise(closeOut(context(8), { facts: second.facts! }))).success).toBe(true);
    expect(names()).toEqual(['CloseOut', 'LastLook', 'CloseOut']);
  }, 60_000);
});

describe('a change while the gate reads (PAN-7465)', () => {
  it.each<[string, (hub: Hub) => void, string]>([
    ['a pull request is opened', (hub) => { hub.prs.push({ number: 200, branch: 'feature/web-7', state: 'OPEN', head: 'e'.repeat(40) }); }, '#200'],
    ['the branch gets a new commit', (hub) => { hub.branches['feature/web-7'] = 'e'.repeat(40); }, 'feature/web-7'],
    ['the issue is parked', (hub) => { hub.issue.labels.push('parked'); }, 'WEB-7 was parked'],
    ['the issue goes back to work', (hub) => { hub.issue.labels = hub.issue.labels.filter((label) => label !== 'verifying-on-main'); }, 'lost the label verifying-on-main'],
    ['a new branch is pushed', (hub) => { hub.branches['feature/web-7-more'] = 'e'.repeat(40); }, 'feature/web-7-more'],
    ['GitHub does not answer the last look', (hub) => { hub.fails.add('LastLook'); }, ''],
  ])('stops everything when %s', async (_, change, said) => {
    const hub = await addIssue(7);
    hub.after.CloseOut = () => change(hub);
    const result = await close(7);
    const stop = result.steps.find(({ step }) => step === 'close-out:last-look');
    expect(result.success).toBe(false);
    expect(stop?.error).toContain('Stopped before any cleanup');
    expect(stop?.error).toContain(said);
    expect(existsSync(worktree(7))).toBe(true);
    expect(hub.issue).toMatchObject({ state: 'OPEN', comments: [] });
    expect(hub.issue.labels).not.toContain('closed-out');
  }, 60_000);

  it('stops everything when a closed issue is reopened', async () => {
    const hub = await addIssue(7);
    Object.assign(hub.issue, { state: 'CLOSED', closedAt: '2026-12-26T12:00:00Z' });
    hub.after.CloseOut = () => { Object.assign(hub.issue, { state: 'OPEN', closedAt: null }); };
    const result = await close(7);
    expect(result.success).toBe(false);
    expect(result.steps.find(({ step }) => step === 'close-out:last-look')?.error).toContain('WEB-7 was reopened');
    expect(existsSync(worktree(7))).toBe(true);
    expect(hub.issue).toMatchObject({ state: 'OPEN', comments: [] });
  }, 60_000);

  it('keeps a workspace that gets unsaved work after the last look', async () => {
    const hub = await addIssue(7);
    hub.after.LastLook = () => writeFileSync(join(worktree(7), 'unsaved.txt'), 'not committed');
    const result = await close(7);
    expect(result.steps.find(({ step }) => step === 'teardown:work-kept')?.details?.join()).toContain('Kept');
    expect(existsSync(join(worktree(7), 'unsaved.txt'))).toBe(true);
  }, 60_000);

  it('keeps a workspace that gets a commit after the last look', async () => {
    const hub = await addIssue(7);
    hub.after.LastLook = () => {
      writeFileSync(join(worktree(7), 'late.txt'), 'late');
      execFileSync('git', ['add', '.'], { cwd: worktree(7) });
      execFileSync('git', ['commit', '-q', '-m', 'late'], { cwd: worktree(7) });
    };
    const result = await close(7);
    expect(result.steps.find(({ step }) => step === 'teardown:work-kept')?.details?.join()).toContain('Kept');
    expect(existsSync(join(worktree(7), 'late.txt'))).toBe(true);
  }, 60_000);

  it.each(['issue', 'b0', 'pushed', 'closedOut'])('deletes nothing when GitHub does not answer for %s', async (part) => {
    const hub = await addIssue(7);
    hub.fails.add(part);
    const result = await close(7);
    expect(result.success).toBe(false);
    expect(existsSync(worktree(7))).toBe(true);
    expect(hub.issue).toMatchObject({ state: 'OPEN', comments: [] });
  }, 60_000);

  it('stops before anything is deleted when the first question has no answer', async () => {
    const hub = await addIssue(7);
    hub.fails.add('CloseOut');
    const result = await close(7);
    expect(result.success).toBe(false);
    expect(existsSync(worktree(7))).toBe(true);
    expect(hub.issue).toMatchObject({ state: 'OPEN', comments: [] });
  }, 60_000);
});

describe('what one question does not cover is read as before (PAN-7465)', () => {
  it.each<[string, () => Parameters<typeof closeOut>]>([
    ['one with more branches than a page holds', () => {
      hubOf(7).branches = { ...hubOf(7).branches, ...Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`feature/web-70${index}`, 'a'.repeat(40)])) };
      return [context(7), { dodAcceptedBy: 'x' }];
    }],
    ['a tracker that the caller brings', () => [context(7), { dodAcceptedBy: 'x', tracker: { name: 'github' } as never }]],
    ['an abandoned issue', () => [context(7), { abandonDisposition: { reason: 'dropped', by: 'x' } }]],
    ['the rest of an old issue', () => [context(7), { residueDisposition: { reason: 'old', by: 'x' } }]],
  ])('%s', async (_, args) => {
    await addIssue(7);
    await Effect.runPromise(closeOut(...args())).catch(() => null);
    expect(names()).not.toContain('LastLook');
    expect(names().at(-1)).not.toBe('CloseOut');
    expect(names().some((name) => name.startsWith('gh '))).toBe(true);
  }, 60_000);
});
