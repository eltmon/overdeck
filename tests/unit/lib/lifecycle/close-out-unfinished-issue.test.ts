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
import { readCloseOutHolds, type CloseOutHoldDeps } from '../../../../src/lib/lifecycle/close-out-holds.js';
import { conversationOpenWork, readTranscriptWork, type ConversationOpenWorkDeps } from '../../../../src/lib/lifecycle/conversation-open-work.js';
import { archiveIssueHandoffSuccessors } from '../../../../src/lib/lifecycle/handoff-successors.js';
import type { LegacyConversation } from '../../../../src/lib/overdeck/conversations.js';

const CLOSED_AT = Date.parse('2026-12-24T07:52:12.000Z');
const CTX = { issueId: 'PAN-7176', projectPath: '/repo', github: { owner: 'eltmon', repo: 'overdeck', number: 7176 } };
const PART_BODY = 'Part of #7176: items 2, 4, 8 and 10 of the [second ranking](https://github.com/eltmon/overdeck/issues/7176#issuecomment-8020814539). Three commits.';

interface Pr { number: number; title: string; body: string; headRefName: string; state: 'open' | 'merged'; commits?: string[]; isCrossRepository?: boolean }

/** GitHub as `gh` answers it, for the four reads the holds make. */
function github(prs: Pr[], options: { closing?: number[]; branches?: Record<string, string>; onMain?: string[]; spanning?: boolean } = {}): Partial<CloseOutHoldDeps> {
  return {
    gh: async (args) => {
      if (args[0] === 'api') return options.onMain?.some((sha) => args[1]!.endsWith(sha)) ? '0\n' : '3\n';
      const flag = (name: string) => args[args.indexOf(name) + 1];
      const search = args.includes('--search') ? flag('--search')! : null;
      const head = args.includes('--head') ? flag('--head') : null;
      return JSON.stringify(prs.filter((pr) => pr.state === flag('--state')
        && (head === null || pr.headRefName === head)
        && (search === null || pr.commits?.includes(search))).map((pr) => ({ isCrossRepository: false, ...pr })));
    },
    listClosingPullRequests: async () => (options.closing ?? []).map((number) => ({ number, state: 'MERGED', repository: { nameWithOwner: 'eltmon/overdeck' } })),
    listRemoteBranches: async () => Object.entries(options.branches ?? {}).map(([branch, sha]) => `${sha}\trefs/heads/${branch}`).join('\n'),
    repositories: async () => [{ slug: 'eltmon/overdeck', path: '/repo' }],
    hasRegisteredMembers: () => options.spanning ?? false,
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
    getByName: () => conv,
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
    const announce = vi.fn(async () => true);
    const deps = {
      readSettings: async () => ({ auto: true, delayMinutes: 60 }),
      listCandidates: async () => [{ issueId: 'PAN-7176', labels: ['verifying-on-main'] }],
      issuePause: () => 'unpaused' as const,
      readMerge: async () => ({ mergedAt: at('06:28:00.000') }),
      resolveContext: () => CTX,
      workspacePath: () => null,
      checkDeploy: vi.fn(),
      readHolds: (ctx: typeof CTX) => readCloseOutHolds(ctx, github([PR_7227], { branches: { 'feature/pan-7176': '5ce196df' } })),
      runCloseOut,
      notifyClosed: vi.fn(),
      announce,
    } as unknown as AutoCloseOutDeps;

    const actions = await autoCloseOutVerifiedIssues(Date.now(), deps);

    expect(runCloseOut).not.toHaveBeenCalled();
    expect(actions).toEqual(['auto-close-out: PAN-7176 waits: no merged pull request closes PAN-7176: #7227 delivers only a part of it']);
    expect(announce).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('PAN-7176'), expect.objectContaining({
      issueId: 'PAN-7176', audience: 'timeline', message: expect.stringContaining('#7227 delivers only a part of it'), details: expect.stringContaining('pan close PAN-7176'),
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
