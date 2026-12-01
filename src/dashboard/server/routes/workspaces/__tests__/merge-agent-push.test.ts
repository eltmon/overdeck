/**
 * PAN-5780: when a manual merge hands its rebase to the work agent, the merge
 * lands whatever the agent pushes. `agentPushRefusal` lets the push through
 * only when it is the reviewed head rebased onto (or merged with) main. These
 * tests build real repositories, because patch-ids and merge bases are what
 * the check reads.
 */
import { exec, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agentPushRefusal, polyrepoPushRefusal } from '../merge-agent-push.js';
import { manualMergeStart, polyrepoMergeStart, type GitRun } from '../merge-target.js';

const execAsync = promisify(exec);

let root: string;
let work: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Like `git`, with a fixed commit date, so date order and topological order can differ. */
function gitAt(date: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }).trim();
}

/** A ten-line file whose line `n` (1-based) reads `text`. */
function lines(changes: Record<number, string> = {}): string {
  return Array.from({ length: 10 }, (_, i) => changes[i + 1] ?? `line ${i + 1}`).join('\n') + '\n';
}

function commit(message: string, files: Record<string, string>): string {
  for (const [file, content] of Object.entries(files)) writeFileSync(join(work, file), content);
  git('add', '-A');
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD');
}

const run: GitRun = args => execAsync(`git ${args}`, { cwd: work, encoding: 'utf-8' });

/** Main moves on and the feature branch, checked out again, is left at the reviewed head. */
function advanceMain(files: Record<string, string>): void {
  git('checkout', '-q', 'main');
  commit('main: moves on', files);
  git('push', '-q', 'origin', 'main');
  git('checkout', '-q', 'feature/pan-1');
}

/** The work agent's push: whatever HEAD is now, force-pushed to the PR branch. */
function agentPush(): string {
  git('push', '-q', '--force', 'origin', 'HEAD:feature/pan-1');
  return git('rev-parse', 'HEAD');
}

let reviewedHead: string;
const check = (newHead: string) => agentPushRefusal(run, { reviewedHead, newHead, targetBranch: 'main' });
/** PAN-5782: the polyrepo start check for repo `fe`, against the head its review approval recorded. */
const startCheck = (heads: Record<string, string> = { fe: reviewedHead }) =>
  polyrepoMergeStart(run, { repoKey: 'fe', sourceBranch: 'feature/pan-1' }, 'PAN-1', heads);
const originHead = () => git('ls-remote', 'origin', 'refs/heads/feature/pan-1').split(/\s+/)[0];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-5780-agent-push-'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, 'origin.git')]);
  work = join(root, 'work');
  execFileSync('git', ['clone', '-q', join(root, 'origin.git'), work], { stdio: 'ignore' });
  git('config', 'user.email', 'test@overdeck.local');
  git('config', 'user.name', 'Overdeck Test');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  commit('base', { 'shared.ts': lines(), 'other.ts': lines() });
  git('push', '-q', 'origin', 'main');
  git('checkout', '-q', '-b', 'feature/pan-1');
  commit('feat: edit shared and add feature', { 'shared.ts': lines({ 6: 'feature six' }), 'feature.ts': 'export const a = 1;\n' });
  reviewedHead = commit('feat: extend feature', { 'feature.ts': 'export const a = 1;\nexport const b = 2;\n' });
  git('push', '-q', 'origin', 'feature/pan-1');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('agentPushRefusal (PAN-5780)', () => {
  it('passes a clean rebase onto main', async () => {
    advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    git('rebase', '-q', 'origin/main');

    await expect(check(agentPush())).resolves.toBeNull();
  });

  it('passes a conflict resolution, whose patch-id changes, inside a file both sides changed', async () => {
    advanceMain({ 'shared.ts': lines({ 6: 'main six' }) });
    expect(() => git('rebase', '-q', 'origin/main')).toThrow();
    writeFileSync(join(work, 'shared.ts'), lines({ 6: 'main six and feature six' }));
    git('add', 'shared.ts');
    execFileSync('git', ['-c', 'core.editor=true', 'rebase', '--continue'], { cwd: work, stdio: 'ignore' });
    const pushed = agentPush();
    expect(git('show', `${pushed}~1`, '--format=', '--', 'shared.ts')).toContain('main six and feature six');

    await expect(check(pushed)).resolves.toBeNull();
  });

  it('passes main merged into the branch, as `pan sync-main` does', async () => {
    advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    git('merge', '-q', '--no-edit', 'origin/main');

    await expect(check(agentPush())).resolves.toBeNull();
  });

  it('refuses a push that adds a commit, naming it', async () => {
    advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    git('rebase', '-q', 'origin/main');
    commit('fix: something nobody reviewed', { 'feature.ts': 'export const a = 1;\nexport const b = 3;\n' });
    const pushed = agentPush();

    const refusal = await check(pushed);
    expect(refusal).toContain(`the work agent's push ${pushed.slice(0, 12)} is not only the reviewed PR head ${reviewedHead.slice(0, 12)} rebased onto main`);
    expect(refusal).toContain('it has 3 commit(s) where the review had 2; not reviewed: "fix: something nobody reviewed"');
    expect(refusal).toContain('need a new review');
  });

  it('refuses a push that folds a file the review never saw into a rebased commit', async () => {
    advanceMain({ 'shared.ts': lines({ 6: 'main six' }) });
    expect(() => git('rebase', '-q', 'origin/main')).toThrow();
    writeFileSync(join(work, 'shared.ts'), lines({ 6: 'main six and feature six' }));
    writeFileSync(join(work, 'backdoor.ts'), 'export const open = true;\n');
    git('add', 'shared.ts', 'backdoor.ts');
    execFileSync('git', ['-c', 'core.editor=true', 'rebase', '--continue'], { cwd: work, stdio: 'ignore' });

    await expect(check(agentPush())).resolves.toContain('changes backdoor.ts, which its reviewed commit did not');
  });

  it('refuses a merge commit that brings in a file the review never saw', async () => {
    advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    git('merge', '-q', '--no-commit', 'origin/main');
    writeFileSync(join(work, 'backdoor.ts'), 'export const open = true;\n');
    git('add', 'backdoor.ts');
    git('commit', '-q', '--no-edit');

    await expect(check(agentPush())).resolves.toContain('it changes backdoor.ts, which the reviewed change did not');
  });

  it('refuses a rebased commit that changes a reviewed file main never touched', async () => {
    advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    git('rebase', '-q', 'origin/main');
    writeFileSync(join(work, 'feature.ts'), 'export const a = 1;\nexport const b = 999;\n');
    git('commit', '-q', '-a', '--amend', '--no-edit');

    await expect(check(agentPush())).resolves.toContain('it changes feature.ts differently from the reviewed head, although main did not change them');
  });

  // CodeRabbit on #5781: a trimmed path would let ` shared.ts` pass as the reviewed `shared.ts`.
  it('refuses a new file whose name differs from a reviewed one only by a space', async () => {
    advanceMain({ 'shared.ts': lines({ 6: 'main six' }) });
    expect(() => git('rebase', '-q', 'origin/main')).toThrow();
    writeFileSync(join(work, 'shared.ts'), lines({ 6: 'main six and feature six' }));
    writeFileSync(join(work, ' shared.ts'), 'export const open = true;\n');
    git('add', 'shared.ts', ' shared.ts');
    execFileSync('git', ['-c', 'core.editor=true', 'rebase', '--continue'], { cwd: work, stdio: 'ignore' });

    await expect(check(agentPush())).resolves.toContain('changes  shared.ts, which its reviewed commit did not');
  });

  // CodeRabbit on #5781: a reviewed commit that the push keeps but empties must not pass the subset check.
  it('refuses a push that keeps a reviewed commit but empties it', async () => {
    // Main takes the first commit's change (with more), so rebasing it leaves an empty commit.
    advanceMain({ 'shared.ts': lines({ 6: 'feature six' }), 'feature.ts': 'export const a = 1;\n', 'other.ts': lines({ 1: 'main one' }) });
    git('rebase', '-q', '--empty=keep', 'origin/main');
    const pushed = agentPush();
    expect(git('diff-tree', '-r', '--no-commit-id', '--name-only', `${pushed}~1`)).toBe('');

    await expect(check(pushed)).resolves.toContain('"feat: edit shared and add feature" is empty, so the reviewed change it held is missing');
  });

  it('refuses a push that rewords a reviewed commit', async () => {
    advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    git('rebase', '-q', 'origin/main');
    git('commit', '-q', '--amend', '-m', 'feat: something else entirely');

    await expect(check(agentPush())).resolves.toContain('commit 2 is "feat: something else entirely" where the review had "feat: extend feature"');
  });

  it('refuses a push that squashes the reviewed commits', async () => {
    advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    git('rebase', '-q', 'origin/main');
    git('reset', '-q', '--soft', 'origin/main');
    git('commit', '-q', '-m', 'feat: everything');

    await expect(check(agentPush())).resolves.toContain('it has 1 commit(s) where the review had 2');
  });

  it('refuses when git cannot read the push', async () => {
    const refusal = await check('f'.repeat(40));
    expect(refusal).toContain(`could not compare the work agent's push ffffffffffff with the reviewed PR head ${reviewedHead.slice(0, 12)}`);
  });

  it('checks each pushed polyrepo repo and names the one that refuses', async () => {
    advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    git('rebase', '-q', 'origin/main');
    const clean = agentPush();
    commit('fix: unreviewed', { 'feature.ts': 'export const z = 0;\n' });
    const extra = agentPush();
    const repos = ['fe', 'api', 'docs'].map(repoKey => ({ repoKey, sourceBranch: 'feature/pan-1', targetBranch: 'main' }));
    const reviewed = new Map([['fe', reviewedHead], ['api', reviewedHead], ['docs', reviewedHead]]);

    // A repo still at its reviewed head passes; every repo's merge head is checked.
    await expect(polyrepoPushRefusal(repos, reviewed, new Map([['fe', clean], ['api', reviewedHead], ['docs', reviewedHead]]), () => run)).resolves.toBeNull();
    const refused = await polyrepoPushRefusal(repos, reviewed, new Map([['fe', clean], ['api', extra], ['docs', reviewedHead]]), () => run);
    expect(refused).toEqual({ repoKeys: ['api'], refusal: expect.stringContaining("api: the work agent's push") });
    // #5781 review: the refused push is taken off the branch, so a retry cannot start from it.
    expect(refused?.refusal).toContain(`Overdeck reset feature/pan-1 on origin to the reviewed head ${reviewedHead.slice(0, 12)}`);
    expect(git('ls-remote', 'origin', 'refs/heads/feature/pan-1').split(/\s+/)[0]).toBe(reviewedHead);
    // The retry's start check then refuses: the refused commits are still the workspace HEAD.
    await expect(startCheck()).resolves.toEqual({ refusal: expect.stringContaining(`fe's workspace HEAD ${extra.slice(0, 12)} is not its reviewed head ${reviewedHead.slice(0, 12)}`) });
    await expect(polyrepoPushRefusal(repos, reviewed, new Map([['fe', clean], ['api', reviewedHead]]), () => run))
      .resolves.toEqual({ repoKeys: ['docs'], refusal: 'Cannot merge: docs has no merge head to compare; merge again' });
  });

  it('reports, and does not hide, a refused push it could not reset because the branch moved again', async () => {
    advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    git('rebase', '-q', 'origin/main');
    const extra = (commit('fix: unreviewed', { 'feature.ts': 'export const z = 0;\n' }), agentPush());
    commit('fix: and another', { 'feature.ts': 'export const z = 1;\n' });
    agentPush();
    const repos = [{ repoKey: 'fe', sourceBranch: 'feature/pan-1', targetBranch: 'main' }];

    const refused = await polyrepoPushRefusal(repos, new Map([['fe', reviewedHead]]), new Map([['fe', extra]]), () => run);

    expect(refused?.refusal).toContain(`Overdeck could not reset feature/pan-1 on origin to the reviewed head ${reviewedHead.slice(0, 12)}`);
    expect(refused?.refusal).toContain('reset it by hand. Until it is reset or a new review approves it, every merge of this repo refuses');
  });

  // Flywheel review of #5781: a foreman branch merges its workers' branches. Date order
  // interleaves their commits differently from the order a rebase replays them.
  it('passes a rebased foreman branch whose merged worker commits are out of date order', async () => {
    git('checkout', '-q', '-b', 'worker-late', 'feature/pan-1');
    writeFileSync(join(work, 'late.ts'), 'export const late = 1;\n');
    git('add', 'late.ts');
    gitAt('2026-01-01T00:00:30Z', 'commit', '-q', '-m', 'worker: late');
    git('checkout', '-q', '-b', 'worker-early', 'feature/pan-1');
    writeFileSync(join(work, 'early.ts'), 'export const early = 1;\n');
    git('add', 'early.ts');
    gitAt('2026-01-01T00:00:10Z', 'commit', '-q', '-m', 'worker: early');
    git('checkout', '-q', 'feature/pan-1');
    gitAt('2026-01-01T00:01:00Z', 'merge', '-q', '--no-ff', '--no-edit', 'worker-late');
    gitAt('2026-01-01T00:02:00Z', 'merge', '-q', '--no-ff', '--no-edit', 'worker-early');
    reviewedHead = git('rev-parse', 'HEAD');
    git('push', '-q', 'origin', 'feature/pan-1');
    advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    git('rebase', '-q', 'origin/main');

    await expect(check(agentPush())).resolves.toBeNull();
  });

  // Flywheel re-review of #5781: stopping at the first refused repo left a second one's unreviewed push on its branch.
  it('checks and resets every refused repo, and names them all', async () => {
    const first = work;
    execFileSync('git', ['clone', '-q', '--bare', join(root, 'origin.git'), join(root, 'origin2.git')], { stdio: 'ignore' });
    const second = join(root, 'work2');
    execFileSync('git', ['clone', '-q', '-b', 'feature/pan-1', join(root, 'origin2.git'), second], { stdio: 'ignore' });
    const refusedPush = (dir: string): string => {
      work = dir;
      git('config', 'user.email', 'test@overdeck.local');
      git('config', 'user.name', 'Overdeck Test');
      advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
      git('rebase', '-q', 'origin/main');
      commit('fix: unreviewed', { 'feature.ts': 'export const z = 0;\n' });
      return agentPush();
    };
    const pushed = new Map([['fe', refusedPush(first)], ['api', refusedPush(second)]]);
    work = first;
    const dirs: Record<string, string> = { fe: first, api: second };
    const repos = ['fe', 'api'].map(repoKey => ({ repoKey, sourceBranch: 'feature/pan-1', targetBranch: 'main' }));

    const refused = await polyrepoPushRefusal(repos, new Map([['fe', reviewedHead], ['api', reviewedHead]]), pushed,
      repoKey => args => execAsync(`git ${args}`, { cwd: dirs[repoKey], encoding: 'utf-8' }));

    expect(refused?.repoKeys).toEqual(['fe', 'api']);
    expect(refused?.refusal).toContain('Cannot merge: 2 repos refused (fe, api).');
    expect(refused?.refusal).toContain("fe: the work agent's push");
    expect(refused?.refusal).toContain("api: the work agent's push");
    for (const origin of ['origin.git', 'origin2.git']) {
      expect(execFileSync('git', ['ls-remote', join(root, origin), 'refs/heads/feature/pan-1'], { encoding: 'utf8' }).split(/\s+/)[0]).toBe(reviewedHead);
    }
  });

  // Flywheel re-review of #5781: a failed `git log -p` in the patch-id pipe leaves both sides without a
  // patch-id. Two missing ids must not match, or the per-commit file check is skipped.
  it('applies the per-commit file check when no patch-id could be read', async () => {
    advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    git('reset', '-q', '--hard', 'origin/main');
    git('checkout', '-q', '-B', 'feature/pan-1');
    // The second commit now also edits shared.ts, which its reviewed commit never touched; the final tree is unchanged.
    commit('feat: edit shared and add feature', { 'shared.ts': lines({ 6: 'feature six', 9: 'moved' }), 'feature.ts': 'export const a = 1;\n' });
    commit('feat: extend feature', { 'shared.ts': lines({ 6: 'feature six' }), 'feature.ts': 'export const a = 1;\nexport const b = 2;\n' });
    const pushed = agentPush();
    const noPatchIds: GitRun = args => (args.includes('git patch-id') ? Promise.resolve({ stdout: '' }) : run(args));

    await expect(agentPushRefusal(noPatchIds, { reviewedHead, newHead: pushed, targetBranch: 'main' }))
      .resolves.toContain('"feat: extend feature" changes shared.ts, which its reviewed commit did not');
  });

  // Flywheel on #5781: a push that could not be verified is reset too. A rolled-back push can be
  // pushed again; left on origin, it would be the retry's start head and merge with no comparison.
  it('resets origin, with the lease, when the comparison cannot run, and the retry then refuses', async () => {
    advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    git('rebase', '-q', 'origin/main');
    const pushed = agentPush();
    const fetchFails: GitRun = args => (args === 'fetch origin main' ? Promise.reject(new Error('network down')) : run(args));
    const repos = [{ repoKey: 'fe', sourceBranch: 'feature/pan-1', targetBranch: 'main' }];

    const refused = await polyrepoPushRefusal(repos, new Map([['fe', reviewedHead]]), new Map([['fe', pushed]]), () => fetchFails);

    expect(refused?.refusal).toContain("could not compare fe: the work agent's push");
    expect(refused?.refusal).toContain(`Overdeck reset feature/pan-1 on origin to the reviewed head ${reviewedHead.slice(0, 12)} because the push could not be verified`);
    expect(git('ls-remote', 'origin', 'refs/heads/feature/pan-1').split(/\s+/)[0]).toBe(reviewedHead);
    await expect(startCheck()).resolves.toEqual({ refusal: expect.stringContaining(`fe's workspace HEAD ${pushed.slice(0, 12)} is not its reviewed head ${reviewedHead.slice(0, 12)}`) });
  });

  it('leaves an unverified push in place, and says so, when the lease fails', async () => {
    advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    git('rebase', '-q', 'origin/main');
    const pushed = agentPush();
    commit('fix: later', { 'feature.ts': 'export const z = 1;\n' });
    const later = agentPush();
    const fetchFails: GitRun = args => (args === 'fetch origin main' ? Promise.reject(new Error('network down')) : run(args));
    const repos = [{ repoKey: 'fe', sourceBranch: 'feature/pan-1', targetBranch: 'main' }];

    const refused = await polyrepoPushRefusal(repos, new Map([['fe', reviewedHead]]), new Map([['fe', pushed]]), () => fetchFails);

    expect(refused?.refusal).toContain('Overdeck could not reset feature/pan-1 on origin');
    expect(git('ls-remote', 'origin', 'refs/heads/feature/pan-1').split(/\s+/)[0]).toBe(later);
  });
});

/**
 * PAN-5782: a polyrepo repo merges only the head its review approval recorded.
 * Each case below would pass a check against the pushed branch (shown with
 * `manualMergeStart(run, branch, null)`, the call the polyrepo path made
 * before), and refuses against the recorded reviewed head.
 */
describe('polyrepoMergeStart against the recorded reviewed head (PAN-5782)', () => {
  const repos = [{ repoKey: 'fe', sourceBranch: 'feature/pan-1', targetBranch: 'main' }];

  /** The merge refuses this push and resets origin to the reviewed head; returns the refused head. */
  function refusedAndReset(): Promise<string> {
    advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    git('rebase', '-q', 'origin/main');
    commit('fix: unreviewed', { 'feature.ts': 'export const z = 0;\n' });
    const extra = agentPush();
    return polyrepoPushRefusal(repos, new Map([['fe', reviewedHead]]), new Map([['fe', extra]]), () => run).then((refused) => {
      expect(refused?.refusal).toContain('Overdeck reset feature/pan-1 on origin');
      expect(originHead()).toBe(reviewedHead);
      return extra;
    });
  }

  it('passes a repo whose pushed branch and workspace are both at the reviewed head', async () => {
    await expect(startCheck()).resolves.toEqual({ head: reviewedHead });
  });

  it('refuses a repo with no recorded reviewed head, without reading the pushed branch', async () => {
    await expect(startCheck({ api: reviewedHead })).resolves.toEqual({
      refusal: expect.stringContaining('the review recorded no reviewed head for fe. Re-request review (`pan review request PAN-1`)'),
    });
  });

  it('refuses a repo whose head moved after the approval', async () => {
    const moved = commit('fix: after the approval', { 'feature.ts': 'export const late = 1;\n' });
    git('push', '-q', 'origin', 'feature/pan-1');
    await expect(manualMergeStart(run, 'feature/pan-1', null)).resolves.toEqual({ head: moved });

    await expect(startCheck()).resolves.toEqual({
      refusal: expect.stringContaining(`fe's pushed branch is at ${moved.slice(0, 12)}, not its reviewed head ${reviewedHead.slice(0, 12)}`),
    });
  });

  it('refuses the retry after a reset that lost its lease', async () => {
    advanceMain({ 'other.ts': lines({ 1: 'main one' }) });
    git('rebase', '-q', 'origin/main');
    const extra = (commit('fix: unreviewed', { 'feature.ts': 'export const z = 0;\n' }), agentPush());
    commit('fix: and another', { 'feature.ts': 'export const z = 1;\n' });
    const later = agentPush();
    const refused = await polyrepoPushRefusal(repos, new Map([['fe', reviewedHead]]), new Map([['fe', extra]]), () => run);
    expect(refused?.refusal).toContain('Overdeck could not reset feature/pan-1 on origin');
    expect(originHead()).toBe(later);
    await expect(manualMergeStart(run, 'feature/pan-1', null)).resolves.toEqual({ head: later });

    await expect(startCheck()).resolves.toEqual({
      refusal: expect.stringContaining(`fe's pushed branch is at ${later.slice(0, 12)}, not its reviewed head ${reviewedHead.slice(0, 12)}`),
    });
  });

  it("refuses the agent's re-push after the reset moved the shared tracking ref", async () => {
    const extra = await refusedAndReset();
    // The reset updated the workspace's own origin/feature/pan-1, so the lease holds and the re-push lands.
    git('push', '-q', '--force-with-lease', 'origin', 'HEAD:feature/pan-1');
    expect(originHead()).toBe(extra);
    await expect(manualMergeStart(run, 'feature/pan-1', null)).resolves.toEqual({ head: extra });

    await expect(startCheck()).resolves.toEqual({
      refusal: expect.stringContaining(`fe's pushed branch is at ${extra.slice(0, 12)}, not its reviewed head ${reviewedHead.slice(0, 12)}`),
    });
  });

  it('refuses an operator push after the remedy message until a new review records it', async () => {
    const extra = await refusedAndReset();
    const remedy = await startCheck();
    expect(remedy).toEqual({ refusal: expect.stringContaining('need a new review: push them and re-request review (`pan review request PAN-1`)') });
    // The operator pushes the workspace, as an older remedy text told them to.
    git('push', '-q', '--force', 'origin', 'HEAD:feature/pan-1');
    await expect(manualMergeStart(run, 'feature/pan-1', null)).resolves.toEqual({ head: extra });

    await expect(startCheck()).resolves.toEqual({
      refusal: expect.stringContaining(`fe's pushed branch is at ${extra.slice(0, 12)}, not its reviewed head ${reviewedHead.slice(0, 12)}`),
    });
    // A new review that approves the pushed commits records them, and the merge may start there.
    await expect(startCheck({ fe: extra })).resolves.toEqual({ head: extra });
  });
});
