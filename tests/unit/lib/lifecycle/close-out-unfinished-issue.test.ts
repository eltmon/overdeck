/**
 * PAN-7259, the real case: on 2026-12-24 at 07:52:12Z the automatic close-out
 * closed #7176 after #7227 ("Part of #7176") and archived its conversation. The
 * conversation's turn had ended at 07:48:34 with a background check running, in
 * a worktree it had created for another open issue.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __resetAutoCloseOutPatrolForTests, autoCloseOutVerifiedIssues, type AutoCloseOutDeps } from '../../../../src/lib/cloister/auto-close-out-patrol.js';
import { closeOutWarnings } from '../../../../src/lib/lifecycle/close-out-warnings.js';
import { commitIsMerged, readCloseOutHolds, readIssueHistory, type CloseOutHoldDeps } from '../../../../src/lib/lifecycle/close-out-holds.js';
import { conversationOpenWork, readTranscriptWork, type ConversationOpenWorkDeps } from '../../../../src/lib/lifecycle/conversation-open-work.js';
import { archiveIssueHandoffSuccessors } from '../../../../src/lib/lifecycle/handoff-successors.js';
import { isPlanPullRequestBody, issueReferenceLine, saysPartOfIssue } from '../../../../src/lib/issue-pr-reference.js';
import type { LegacyConversation } from '../../../../src/lib/overdeck/conversations.js';

const CLOSED_AT = Date.parse('2026-12-24T07:52:12.000Z');
const CTX = { issueId: 'PAN-7176', projectPath: '/repo', github: { owner: 'eltmon', repo: 'overdeck', number: 7176 } };
const PART_BODY = 'Part of #7176: items 2, 4, 8 and 10 of the [second ranking](https://github.com/eltmon/overdeck/issues/7176#issuecomment-8020814539). Three commits.';

interface Pr { number: number; title: string; body: string; headRefName: string; state: 'open' | 'merged'; commits?: string[]; isCrossRepository?: boolean }

/** GitHub as `gh` answers it, for the four reads the holds make. */
function github(prs: Pr[], options: { closing?: number[]; openClosing?: number[]; foreignClosing?: number[]; branches?: Record<string, string>; onMain?: string[]; spanning?: boolean; closedOutAt?: string; reopenedAt?: string; closingBranch?: string; trees?: Record<string, object>; content?: (sha: string, pullRequests: readonly number[]) => boolean; calls?: string[] } = {}): Partial<CloseOutHoldDeps> {
  return {
    gh: async (args) => {
      options.calls?.push(args.join(' '));
      const tree = /\/git\/trees\/(\w+)/.exec(args[1]!)?.[1];
      if (tree) {
        if (!options.trees?.[tree]) throw new Error('HTTP 502');
        return JSON.stringify(options.trees[tree]);
      }
      if (args[0] === 'api') return options.onMain?.some((sha) => args[1]!.endsWith(sha)) ? '0\n' : '3\n';
      const flag = (name: string) => args[args.indexOf(name) + 1];
      const search = args.includes('--search') ? flag('--search')! : null;
      const head = args.includes('--head') ? flag('--head') : null;
      return JSON.stringify(prs.filter((pr) => pr.state === flag('--state')
        && (head === null || pr.headRefName === head)
        && (search === null || pr.commits?.includes(search))).map((pr) => ({ isCrossRepository: false, mergedAt: at('06:28:00.000'), ...pr })));
    },
    listClosingPullRequests: async () => [
      ...(options.closing ?? []).map((number) => ({ number, state: 'MERGED', mergedAt: at('06:28:00.000'), headRefName: options.closingBranch ?? 'feature/pan-7000', repository: { nameWithOwner: 'eltmon/overdeck' } })),
      ...(options.openClosing ?? []).map((number) => ({ number, state: 'OPEN', mergedAt: null, repository: { nameWithOwner: 'eltmon/overdeck' } })),
      ...(options.foreignClosing ?? []).map((number) => ({ number, state: 'MERGED', mergedAt: at('06:28:00.000'), repository: { nameWithOwner: 'stranger/overdeck' } })),
    ],
    readHistory: async () => ({
      closedOutAt: options.closedOutAt ? Date.parse(options.closedOutAt) : null,
      reopenedAt: options.reopenedAt ? Date.parse(options.reopenedAt) : null,
    }),
    listRemoteBranches: async () => Object.entries(options.branches ?? {}).map(([branch, sha]) => `${sha}\trefs/heads/${branch}`).join('\n'),
    contentIsMerged: async (_path, sha, pullRequests) => options.content?.(sha, pullRequests) ?? false,
    repositories: async () => [{ slug: 'eltmon/overdeck', path: '/repo' }],
    hasMemberSet: () => options.spanning ?? false,
    issueBranch: (issueId) => `feature/${issueId.toLowerCase()}`,
  };
}

const PR_7227: Pr = { number: 7227, title: 'PAN-7176: Look up session files', body: PART_BODY, headRefName: 'feature/pan-7176', state: 'merged', commits: ['5ce196df'] };
const holds = async (prs: Pr[], options: Parameters<typeof github>[1] = {}, issueId = 'PAN-7176') =>
  (await readCloseOutHolds({ ...CTX, issueId, github: { ...CTX.github, number: Number(issueId.slice(4)) } }, github(prs, options))).map(({ kind, text }) => `${kind}: ${text}`);

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-7259-')));
  __resetAutoCloseOutPatrolForTests();
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });

/** A project with an `origin` and the conversation's own worktree, everything pushed. */
function repository(): { project: string; own: string; add: (name: string, branch: string) => string } {
  const origin = join(root, 'origin.git');
  const project = join(root, 'overdeck');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'init', '-q', '-b', 'main', project);
  git(project, 'config', 'user.email', 'a@b.c');
  git(project, 'config', 'user.name', 'a');
  git(project, 'remote', 'add', 'origin', origin);
  writeFileSync(join(project, 'a.txt'), 'a\n');
  git(project, 'add', '.');
  git(project, 'commit', '-qm', 'a');
  git(project, 'push', '-q', 'origin', 'main');
  const add = (name: string, branch: string) => {
    git(project, 'worktree', 'add', '-q', '-b', branch, join(root, name), 'main');
    return join(root, name);
  };
  return { project, own: add('hoff-pan-7176', 'pan-7176-next'), add };
}

const at = (time: string) => `2026-12-24T${time}Z`;
const toolUse = (time: string, id: string, input: Record<string, unknown>, name = 'Bash') => ({
  type: 'assistant', timestamp: at(time), cwd: join(root, 'hoff-pan-7176'),
  message: { id: `m-${id}`, role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] },
});
const toolResult = (time: string, id: string, toolUseResult: Record<string, unknown>) => ({
  type: 'user', timestamp: at(time), toolUseResult,
  message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: 'ok', is_error: false }] },
});
const endTurn = (time: string) => ({
  type: 'assistant', timestamp: at(time),
  message: { id: 'm-end', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Tests, typecheck and lint are running in the background. Nothing is committed yet.' }] },
});
const notification = (time: string, taskId: string, toolUseId: string, status: string) => ({
  type: 'queue-operation', operation: 'enqueue', timestamp: at(time),
  content: `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>${status}</status>\n<summary>Background command "x" ${status}</summary>\n</task-notification>`,
});

const LAUNCH = 'toolu_01TgCzfoeZxgZP5YppK5CdNP';
const started = () => [
  { type: 'user', timestamp: at('07:45:00.000'), message: { role: 'user', content: 'Please fix PAN-7255 too.' } },
];
const createdWorktree = () => [
  toolUse('07:45:38.291', 'toolu_add', { command: `cd ${root}/hoff-pan-7176 && git worktree add -b feature/pan-7255 ${root}/hoff-pan-7255 main 2>&1 | tail -1` }),
  toolResult('07:45:39.000', 'toolu_add', { stdout: '' }),
];
const launchedCheck = () => [
  toolUse('07:48:27.800', LAUNCH, { command: 'bash run7255.sh', description: 'Run typecheck, lint, server and frontend tests for PAN-7255', run_in_background: true }),
  toolResult('07:48:27.910', LAUNCH, { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bzew67bp9', backgroundOutputPath: '/x/tasks/bzew67bp9.output' }),
];

function transcript(...records: object[]): string {
  const folder = join(root, 'projects');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, '82a5660b-5469-4d8e-9949-870416b9c2e4.jsonl');
  writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  utimesSync(file, new Date(at('07:48:34.184')), new Date(at('07:48:34.184')));
  return file;
}

const flywheel = { id: 1, name: 'conv-flywheel', tmuxSession: 'conv-flywheel', status: 'active', archivedAt: null, harness: 'claude-code' } as LegacyConversation;
const conversation = (): LegacyConversation => ({
  id: 2, name: '20261224-e393', tmuxSession: 'conv-20261224-e393', status: 'active', cwd: join(root, 'hoff-pan-7176'), issueId: 'PAN-7176',
  title: 'PAN-7176: the idle dashboard server works too hard', archivedAt: null, harness: 'claude-code', startedBy: 'agent',
} as LegacyConversation);

function workDeps(project: string, overrides: ConversationOpenWorkDeps = {}): ConversationOpenWorkDeps {
  return {
    worktreeList: async () => git(project, 'worktree', 'list', '--porcelain'),
    otherCwds: () => [],
    git: async (args, cwd) => git(cwd, ...args),
    headIsMerged: async () => false,
    openPullRequests: () => [],
    issueMayBeOpen: async (issueId) => issueId === 'PAN-7255',
    now: () => CLOSED_AT,
    ...overrides,
  };
}

async function closeOutConversation(file: string, deps: ConversationOpenWorkDeps, conv = conversation()) {
  const archive = vi.fn(async () => ({ body: { success: true } }));
  const notifyStarter = vi.fn(async () => true);
  const result = await archiveIssueHandoffSuccessors('PAN-7176', {
    listCandidateNames: () => [conv.name],
    getByName: (name) => (name === conv.name ? conv : flywheel),
    getById: () => null,
    getStarter: () => flywheel,
    runtimeState: async () => null,
    sessionFile: async () => file,
    currentSession: async () => null,
    openWork: (row, path, issueId) => conversationOpenWork(row, path, issueId, deps),
    notifyStarter,
    archive,
    invalidateList: () => {},
  });
  return { archive, notifyStarter, details: result.steps.flatMap((step) => step.details ?? []) };
}

describe('the 02:52 case', () => {
  it('does not close #7176 after a pull request that is only a part of it', async () => {
    vi.useFakeTimers({ now: CLOSED_AT });
    const runCloseOut = vi.fn();
    const announce = vi.fn(async () => 'posted' as const);
    const deps = {
      readSettings: async () => ({ auto: true, delayMinutes: 60 }),
      listCandidates: async () => [{ issueId: 'PAN-7176', labels: ['verifying-on-main'] }],
      noteOutlook: () => {},
      issuePause: () => 'unpaused' as const,
      readMerge: async () => ({ mergedAt: at('06:28:00.000') }),
      resolveContext: () => CTX,
      workspacePath: () => null,
      checkDeploy: vi.fn(),
      readHolds: (ctx: typeof CTX) => readCloseOutHolds(ctx, github([PR_7227], { branches: { 'feature/pan-7176': '5ce196df' } })),
      writeRefusal: async () => null,
      runCloseOut,
      notifyClosed: vi.fn(),
      announce,
    } as unknown as AutoCloseOutDeps;

    const actions = await autoCloseOutVerifiedIssues(Date.now(), deps);

    expect(runCloseOut).not.toHaveBeenCalled();
    expect(actions).toEqual(['auto-close-out: PAN-7176 waits: no merged pull request closes PAN-7176: #7227 merged without closing it']);
    expect(announce).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('PAN-7176'), expect.objectContaining({
      issueId: 'PAN-7176', audience: 'timeline', message: expect.stringContaining('#7227 merged without closing it'), details: expect.stringContaining('pan close PAN-7176'),
    }));
  });

  it('keeps the conversation whose turn ended while its background check runs', async () => {
    const { project, add } = repository();
    writeFileSync(join(add('hoff-pan-7255', 'feature/pan-7255'), 'issue-states-known.ts'), 'x\n');
    const file = transcript(...started(), ...createdWorktree(), ...launchedCheck(), endTurn('07:48:34.100'));

    const { archive, notifyStarter, details } = await closeOutConversation(file, workDeps(project));

    expect(archive).not.toHaveBeenCalled();
    expect(notifyStarter).not.toHaveBeenCalled();
    expect(details).toEqual(['Kept 20261224-e393: a background command is still running: Run typecheck, lint, server and frontend tests for PAN-7255']);
  });
});

describe('which merged pull request finishes an issue', () => {
  const branches = { 'feature/pan-7176': '5ce196df' };

  it('accepts a closing reference, also next to an earlier part', async () => {
    expect(await holds([PR_7227], { closing: [7300], branches })).toEqual([]);
  });

  it("accepts the pull request Overdeck opened for the issue's plan", async () => {
    const plan: Pr = { ...PR_7227, body: `${issueReferenceLine('PAN-7176')}\n\n## Acceptance Criteria\n\n- [x] One` };
    expect(await holds([plan], { branches })).toEqual([]);
  });

  it('does not accept a link to the issue, another number, or a plan body that says it is a part', async () => {
    for (const body of ['**Issue:** https://github.com/eltmon/overdeck/issues/7176', '**Issue:** #71760', '**Issue:** #7176\n\nPart 1 of #7176.']) {
      expect(await holds([{ ...PR_7227, body }], { branches }), body).toEqual([expect.stringMatching(/^partial: /)]);
    }
  });

  it('does not count a pull request that merged before the issue was last closed out', async () => {
    const options = { closing: [7300], branches };
    expect(await holds([PR_7227], { ...options, closedOutAt: at('08:00:24.000') })).toEqual(['partial: no pull request merged since the last close-out closes PAN-7176']);
    expect(await holds([PR_7227], { ...options, closedOutAt: at('05:00:00.000') })).toEqual([]);
  });

  it("holds an issue that was reopened after another issue's pull request closed it (#243, #1406)", async () => {
    const options = { closing: [1406], closingBranch: 'feature/pan-1331', branches: {} };
    expect(await holds([], { ...options, reopenedAt: at('07:00:00.000') }, 'PAN-243')).toEqual(['reopened: PAN-243 was reopened after #1406 merged, so its work is not done']);
    expect(await holds([], { ...options, reopenedAt: at('05:00:00.000') }, 'PAN-243')).toEqual([]);
  });

  it("holds an issue that was reopened after its own pull request finished it, by reference or as the plan's", async () => {
    const reopenedAt = at('07:00:00.000');
    const text = ['reopened: PAN-7176 was reopened after #7227 merged, so its work is not done'];
    const plan: Pr = { ...PR_7227, body: issueReferenceLine('PAN-7176') };
    expect(await holds([PR_7227], { closing: [7227], closingBranch: 'feature/pan-7176', branches, reopenedAt })).toEqual(text);
    expect(await holds([plan], { branches, reopenedAt })).toEqual(text);
    // A later pull request finishes the reopened issue.
    expect(await holds([{ ...plan, mergedAt: at('07:30:00.000') } as Pr], { branches, reopenedAt })).toEqual([]);
  });

  it('tells a reopen by someone from the one of the post-merge step', () => {
    const label = (name: string, createdAt: string) => ({ createdAt, label: { name } });
    const reopen = (createdAt: string) => ({ createdAt });
    // #7201: GitHub closed it at the merge, the post-merge step labelled and reopened it.
    expect(readIssueHistory([label('verifying-on-main', '2026-12-24T09:16:31Z')], [reopen('2026-12-24T09:16:44Z')]))
      .toEqual({ closedOutAt: null, reopenedAt: null });
    // #7176: closed out by mistake, reopened by the Flywheel.
    expect(readIssueHistory(
      [label('verifying-on-main', '2026-12-24T03:44:18Z'), label('closed-out', '2026-12-24T07:52:15Z')], [reopen('2026-12-24T08:00:24Z')],
    )).toEqual({ closedOutAt: Date.parse('2026-12-24T07:52:15Z'), reopenedAt: Date.parse('2026-12-24T08:00:24Z') });
    // #243 was never labelled. An own reopen that follows does not hide someone's earlier one.
    expect(readIssueHistory([label('verifying-on-main', '2026-05-25T10:00:00Z')], [reopen('2026-05-24T04:57:28Z'), reopen('2026-05-25T10:00:15Z')]))
      .toEqual({ closedOutAt: null, reopenedAt: Date.parse('2026-05-24T04:57:28Z') });
  });

  it('holds nothing after the merge of a plan pull request that closed its issue, which the step after the merge reopened (PAN-8472)', async () => {
    const plan: Pr = { ...PR_7227, body: `${issueReferenceLine('PAN-7176')}\n\nCloses #7176` };
    // GitHub closed it at the merge; the step after the merge labelled it verifying-on-main and reopened it.
    const history = readIssueHistory(
      [{ createdAt: at('06:28:05.000'), label: { name: 'verifying-on-main' } }], [{ createdAt: at('06:28:20.000') }],
    );
    expect(history).toEqual({ closedOutAt: null, reopenedAt: null });
    expect(await holds([plan], { closing: [7227], closingBranch: 'feature/pan-7176', branches: {} })).toEqual([]);
  });

  it("does not count a pull request of a stranger's repository", async () => {
    expect(await holds([PR_7227], { foreignClosing: [9], branches })).toEqual([expect.stringMatching(/^partial: /)]);
  });

  it('leaves an issue with a recorded set of pull requests to that set', async () => {
    expect(await holds([PR_7227], { spanning: true, branches })).toEqual([]);
  });

  it('reads "Part of" for each issue it names', () => {
    expect(saysPartOfIssue('Closes #7192. Part of #7191 and #7178.', 'PAN-7178')).toBe(true);
    expect(saysPartOfIssue('Part 1 of PAN-7164: no request hangs.', 'PAN-7164')).toBe(true);
    expect(saysPartOfIssue('Part of #7191. See #7178.', 'PAN-7178')).toBe(false);
    expect(saysPartOfIssue('Part of #71910', 'PAN-7191')).toBe(false);
    // #7261 quotes the text of #7227; it is no part of #7176 itself.
    expect(saysPartOfIssue('closed #7176 after #7227 ("Part of #7176") and archived', 'PAN-7176')).toBe(false);
    expect(saysPartOfIssue('Intro.\n\n- **Part of #7176**', 'PAN-7176')).toBe(true);
    expect(isPlanPullRequestBody('**Issue:** #7239\r\n\r\n## Acceptance Criteria', 'PAN-7239')).toBe(true);
  });
});

describe('other open work of an issue', () => {
  it('waits for another open pull request, by branch, title or text, and not for a fork or another issue', async () => {
    const open = (number: number, fields: Partial<Pr>): Pr => ({ number, title: 'x', body: '', headRefName: 'x', state: 'open', ...fields });
    const prs = [
      open(1, { headRefName: 'fix/pan-7176-next' }), open(2, { title: 'PAN-7176: more' }), open(3, { body: 'Part of #7176' }),
      open(4, { headRefName: 'feature/pan-71760' }), open(5, { headRefName: 'feature/pan-7176', isCrossRepository: true }), open(6, { body: 'See #7176' }),
    ];
    // The open pull request names its branch already, so the branch is not a second reason.
    expect(await holds(prs, { closing: [7300], branches: { 'fix/pan-7176-next': 'ffff' } })).toEqual([1, 2, 3].map((n) => `open-pr: pull request #${n} of the issue is still open`));
  });

  it('waits for an open pull request that closes the issue from another branch, named once', async () => {
    const own: Pr = { number: 7224, title: 'PAN-7201: x', body: 'Closes #7176.', headRefName: 'feature/pan-7201', state: 'open' };
    expect(await holds([own], { closing: [7300], openClosing: [7224] })).toEqual(['open-pr: pull request #7224 of the issue is still open']);
    expect(await holds([{ ...own, title: 'PAN-7176: x' }], { closing: [7300], openClosing: [7224] })).toHaveLength(1);
  });

  it('accepts a squash-merged branch that stays, a second branch at the same commit, and a commit on main', async () => {
    const merged: Pr = { ...PR_7227, number: 7225, headRefName: 'feature/pan-7199', body: 'Closes #6111.', commits: ['e603aad2'] };
    const branches = { 'feature/pan-7199': 'e603aad2', 'feature/pan-7199-part-2': 'e603aad2', 'pan-7199-old': '0a0a' };
    expect(await holds([merged], { closing: [7225], branches, onMain: ['0a0a'] }, 'PAN-7199')).toEqual([]);
  });

  it('waits for a pushed branch with commits no merged pull request holds', async () => {
    expect(await holds([PR_7227], { closing: [7227], branches: { 'feature/pan-7176': '5ce196df', 'pan-7176-next': 'beef', 'feature/pan-71760': 'dead' } }))
      .toEqual(['open-branch: the pushed branch pan-7176-next has commits that are not merged']);
  });

  describe('a branch that is not meant to be merged (PAN-7453)', () => {
    const tree = (paths: string[], truncated = false) => ({ truncated, tree: [{ path: 'screenshots', type: 'tree' }, ...paths.map((path) => ({ path, type: 'blob' }))] });
    // The real trees of evidence/pan-7396 and evidence/pan-7408.
    const PICTURES_7396 = ['home-low-data', 'home-offline', 'settings-hotspot', 'settings-modes-1280'].map((name) => `screenshots/${name}.png`);
    const PICTURES_7408 = ['screenshots/phone.png', 'screenshots/top-bar-widths.png'];
    const held = (branch: string) => [`open-branch: the pushed branch ${branch} has commits that are not merged`];

    it.each([['PAN-7396', PICTURES_7396], ['PAN-7408', PICTURES_7408]])('does not wait for the pictures of %s, and asks GitHub once about them', async (issueId, pictures) => {
      const branch = `evidence/${issueId.toLowerCase()}`;
      const calls: string[] = [];
      expect(await holds([], { closing: [7397], branches: { [branch]: '5f20c68d' }, trees: { '5f20c68d': tree(pictures) }, calls }, issueId)).toEqual([]);
      expect(calls.filter((call) => call.includes('5f20c68d'))).toEqual(['api repos/eltmon/overdeck/git/trees/5f20c68d?recursive=1']);
    });

    it.each<[string, object | undefined]>([
      ['a source file beside the pictures', tree([...PICTURES_7396, 'src/lib/config.ts'])],
      ['a submodule beside the pictures', { truncated: false, tree: [{ path: 'a.png', type: 'blob' }, { path: 'vendor.png', type: 'commit' }] }],
      ['no file', tree([])],
      ['a tree that GitHub cuts short', tree(PICTURES_7396, true)],
      ['a tree that GitHub does not answer', undefined],
    ])('waits for an evidence branch with %s', async (_name, content) => {
      expect(await holds([], { closing: [7397], branches: { 'evidence/pan-7396': '5f20c68d' }, ...(content ? { trees: { '5f20c68d': content } } : {}) }, 'PAN-7396')).toEqual(held('evidence/pan-7396'));
    });

    it('gives the exemption to no other name', async () => {
      const branches = { 'evidence/pan-7396-next': 'aaaa', 'pan-7396-evidence': 'bbbb', 'evidence/pan-73960': 'cccc' };
      const trees = { aaaa: tree(PICTURES_7396), bbbb: tree(PICTURES_7396), cccc: tree(PICTURES_7396) };
      expect(await holds([], { closing: [7397], branches, trees }, 'PAN-7396')).toEqual([...held('evidence/pan-7396-next'), ...held('pan-7396-evidence')]);
    });

    it('does not wait for a branch whose content came in with a merged pull request of the issue, and compares with each of them', async () => {
      const own: Pr = { number: 7377, title: 'PAN-7212: x', body: '', headRefName: 'feature/pan-7212', state: 'merged', commits: ['c7910d92'] };
      const asked: Array<readonly number[]> = [];
      const options = { closing: [7392], foreignClosing: [9], branches: { 'feature/pan-7212': 'c7910d92', 'feature/pan-7212-part-2': '3c25e556' } };
      expect(await holds([own], { ...options, content: (_sha, numbers) => { asked.push(numbers); return true; } }, 'PAN-7212')).toEqual([]);
      expect(asked).toEqual([[7377, 7392]]); // not asked about the branch the pull request holds
      expect(await holds([own], options, 'PAN-7212')).toEqual(held('feature/pan-7212-part-2'));
    });

    it('asks GitHub nothing more for the comparison', async () => {
      const own: Pr = { number: 7377, title: 'PAN-7212: x', body: '', headRefName: 'feature/pan-7212', state: 'merged' };
      const calls: string[] = [];
      await holds([own], { closing: [7377], branches: { 'feature/pan-7212-part-2': '3c25e556', 'pan-7212-old': 'beef' }, calls }, 'PAN-7212');
      expect(calls.filter((call) => call.includes('--head'))).toHaveLength(1);
      expect(calls).toHaveLength(6); // the issue's merged and open pull requests, and two reads for each branch, as before
    });

    it('waits when the comparison cannot be made', async () => {
      const deps = { ...github([], { closing: [7300], branches: { 'pan-7176-next': 'beef' } }), contentIsMerged: async () => { throw new Error('fatal: could not read from remote'); } };
      expect(await readCloseOutHolds(CTX, deps)).toEqual([{ kind: 'unreadable', text: 'could not read the pushed branches of the issue: fatal: could not read from remote' }]);
    });
  });

  it('reads a commit GitHub does not know as not merged, and passes other failures on', async () => {
    const gh = (stderr: string) => async (args: string[]) => {
      if (args[0] === 'pr') return '[]';
      throw Object.assign(new Error('Command failed: gh api'), { stderr });
    };
    expect(await commitIsMerged('eltmon/overdeck', 'beef', gh('gh: Not Found (HTTP 404)'))).toBe(false);
    await expect(commitIsMerged('eltmon/overdeck', 'beef', gh('gh: Server Error (HTTP 502)'))).rejects.toThrow('Command failed');
  });

  it('waits when a read fails', async () => {
    const failing = { ...github([], { closing: [7300] }), listRemoteBranches: async () => { throw new Error('quota pause'); } };
    expect(await readCloseOutHolds(CTX, failing)).toEqual([{ kind: 'unreadable', text: 'could not read the pushed branches of the issue: quota pause' }]);
  });
});

describe('a conversation whose turn ended', () => {
  const finished = () => [...started(), ...launchedCheck(), notification('07:49:00.000', 'bzew67bp9', LAUNCH, 'completed'), endTurn('07:49:30.000')];

  it('is archived when nothing of it is open, and its starter gets one line', async () => {
    const { project } = repository();
    const { archive, notifyStarter, details } = await closeOutConversation(transcript(...finished()), workDeps(project));
    expect(archive).toHaveBeenCalledExactlyOnceWith('20261224-e393');
    expect(notifyStarter).toHaveBeenCalledExactlyOnceWith(flywheel, expect.stringMatching(/^\[Overdeck\] The close-out of PAN-7176 archived .*20261224-e393.*unarchive 20261224-e393/), 'close-out-archived:PAN-7176:20261224-e393');
    expect(details).toEqual([`Archived 20261224-e393 "${conversation().title}"`, 'Told conv-flywheel']);
  });

  it('is kept for uncommitted work in a worktree it created itself', async () => {
    const { project, add } = repository();
    writeFileSync(join(add('hoff-pan-7255', 'feature/pan-7255'), 'issue-states-known.ts'), 'x\n');
    const { archive, details } = await closeOutConversation(transcript(...createdWorktree(), ...finished()), workDeps(project));
    expect(archive).not.toHaveBeenCalled();
    expect(details).toEqual([`Kept 20261224-e393: unsaved work in ${root}/hoff-pan-7255: 1 uncommitted or untracked paths`]);
  });

  it('is kept for unpushed commits, unless a merged pull request holds them', async () => {
    const { project, own } = repository();
    writeFileSync(join(own, 'a.txt'), 'b\n');
    git(own, 'commit', '-qam', 'b');
    const file = transcript(...finished());
    expect((await closeOutConversation(file, workDeps(project))).details).toEqual([`Kept 20261224-e393: unsaved work in ${own}: 1 commits on no remote branch`]);
    expect((await closeOutConversation(file, workDeps(project, { headIsMerged: async () => true }))).archive).toHaveBeenCalledOnce();
  });

  it('is kept while it works on another open issue, and not for a closed one', async () => {
    const { project, add } = repository();
    add('hoff-pan-7255', 'feature/pan-7255');
    const file = transcript(...createdWorktree(), ...finished());
    expect((await closeOutConversation(file, workDeps(project))).details).toEqual(['Kept 20261224-e393: it works on PAN-7255, which is not closed']);
    expect((await closeOutConversation(file, workDeps(project, { issueMayBeOpen: async () => false }))).archive).toHaveBeenCalledOnce();
  });

  it('is not kept for a worktree that is another conversation\'s working directory', async () => {
    const { project, add } = repository();
    const other = add('hoff-pan-7255', 'feature/pan-7255');
    writeFileSync(join(other, 'x'), 'x\n');
    const file = transcript(...createdWorktree(), ...finished());
    expect((await closeOutConversation(file, workDeps(project, { otherCwds: () => [other] }))).archive).toHaveBeenCalledOnce();
  });

  it('is kept for its open pull request, and when a worktree cannot be checked', async () => {
    const { project } = repository();
    const file = transcript(...finished());
    expect((await closeOutConversation(file, workDeps(project, { openPullRequests: () => ['eltmon/overdeck#7256'] }))).details)
      .toEqual(['Kept 20261224-e393: its pull request eltmon/overdeck#7256 is still open']);
    expect((await closeOutConversation(file, workDeps(project, { git: async () => { throw new Error('git refused'); } }))).details)
      .toEqual([`Kept 20261224-e393: unsaved work in ${root}/hoff-pan-7176: could not be checked: git refused`]);
  });

  it('counts a quiet command and a Monitor watch until its time limit, and nothing for an ended session', async () => {
    const watch = (persistent: boolean) => [
      toolUse('07:40:00.000', 'toolu_w', { description: 'CI run', command: 'watch.sh' }, 'Monitor'),
      toolResult('07:40:00.000', 'toolu_w', { taskId: 'b12facuqk', timeoutMs: 60_000, persistent }),
      endTurn('07:41:00.000'),
    ];
    const { project } = repository();
    const quiet = transcript(...launchedCheck(), endTurn('07:48:34.100'));
    const hoursLater = workDeps(project, { now: () => CLOSED_AT + 5 * 3_600_000 });
    expect((await closeOutConversation(quiet, hoursLater)).archive).not.toHaveBeenCalled();
    expect((await closeOutConversation(quiet, hoursLater, { ...conversation(), status: 'ended' })).archive).toHaveBeenCalledOnce();
    expect((await closeOutConversation(transcript(...watch(true)), workDeps(project))).details).toEqual(['Kept 20261224-e393: a background command is still running: CI run']);
    expect((await closeOutConversation(transcript(...watch(false)), workDeps(project))).archive).toHaveBeenCalledOnce();
  });

  it('reads a command as ended when its end is recorded before its launch, or it was stopped', async () => {
    const { project } = repository();
    // hoff-pan-5863: record 102 is the notification for bmwackq00, record 109 its launch result.
    const [call, launch] = launchedCheck();
    const early = transcript(...started(), call!, notification('07:48:27.900', 'bzew67bp9', LAUNCH, 'completed'), launch!, endTurn('07:48:34.100'));
    expect((await closeOutConversation(early, workDeps(project))).archive).toHaveBeenCalledOnce();
    const stopped = transcript(...launchedCheck(), toolUse('07:48:30.000', 'toolu_s', { task_id: 'bzew67bp9' }, 'TaskStop'), toolResult('07:48:30.500', 'toolu_s', { message: 'stopped' }), endTurn('07:48:34.100'));
    expect((await closeOutConversation(stopped, workDeps(project))).archive).toHaveBeenCalledOnce();
  });

  it('ignores the background work a fork copied from its parent', async () => {
    const copied = launchedCheck().map((record) => ({ ...record, forkedFrom: { sessionId: 'p' } }));
    expect((await readTranscriptWork(transcript(...copied, endTurn('07:48:34.100')))).background.size).toBe(0);
  });
});

describe('pan close', () => {
  it('names what is not finished and what would be lost, and never throws', async () => {
    const { project, own } = repository();
    writeFileSync(join(own, 'new.txt'), 'x\n');
    const deps = {
      readHolds: (ctx: typeof CTX) => readCloseOutHolds(ctx, github([PR_7227])),
      deletedRepositories: async () => [own, project],
      git: async (args: string[], cwd: string) => git(cwd, ...args),
      unfinishedConversations: async () => { throw new Error('database is locked'); },
    } as unknown as Parameters<typeof closeOutWarnings>[2];
    const ctx = { ...CTX, projectPath: project };
    // An issue that is closed already is not asked whether it is finished.
    expect(await closeOutWarnings(ctx, true, deps)).toHaveLength(2);
    expect(await closeOutWarnings(ctx, false, deps)).toEqual([
      'no merged pull request closes PAN-7176: #7227 merged without closing it',
      `the workspace ${own} has 1 uncommitted or untracked paths; close-out keeps a workspace with unsaved work`,
      'could not check the conversations of the issue: database is locked',
    ]);
  });
});
