import { Command } from 'commander';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ItemNotVerifiable: class ItemNotVerifiable extends Error {
    constructor(message: string, public readonly failures: Array<{ kind: string; itemIds: string[]; reason: string }> = []) {
      super(message);
    }
  },
  claimItem: vi.fn(),
  markItemsDone: vi.fn(),
  setItemStatus: vi.fn(),
  readContinueState: vi.fn(),
  readPlan: vi.fn(),
  commit: vi.fn(),
  repos: vi.fn(),
  repoRoots: vi.fn(),
  withTaskStateLock: vi.fn((_lockPath: string, fn: () => Promise<unknown>) => fn()),
  appendPipelineEntry: vi.fn(),
}));

vi.mock('../../../lib/projects.js', () => ({
  resolveProjectFromIssueSync: () => ({ projectKey: 'test', projectPath: '/tmp/test' }),
  getProjectSync: () => ({ name: 'test', path: '/tmp/test' }),
}));
vi.mock('../../../lib/pan-dir/paths.js', () => ({ resolvePlanHome: (p: string) => p }));
vi.mock('../../../lib/project-repos.js', () => ({
  resolveProjectReposForIssue: () => mocks.repos(),
  computeWorkspaceRepoRoots: (_repos: unknown, _issue: string, workspacePath: string) =>
    mocks.repoRoots().map((dir: string) => ({
      dir: dir === '.' ? workspacePath : `${workspacePath}/${dir}`,
      targetBranch: dir === 'api' ? 'master' : 'main',
    })),
  resolveDefaultBranchForRepo: () => 'trunk',
}));
vi.mock('../../../lib/xbrief/io.js', () => ({ readWorkspacePlanSync: mocks.readPlan }));
vi.mock('../../../lib/xbrief/continue-state.js', () => ({
  claimItem: mocks.claimItem,
  markItemsDone: mocks.markItemsDone,
  setItemStatus: mocks.setItemStatus,
  readContinueState: mocks.readContinueState,
  ItemNotVerifiable: mocks.ItemNotVerifiable,
}));
vi.mock('../../../lib/overdeck/plan-artifact-commit.js', () => ({
  commitPlanArtifacts: mocks.commit,
  planArtifactCommitMessage: (id: string) => `chore(workspace): plan artifacts for ${id}`,
}));
vi.mock('../../../lib/cloister/pipeline-journal.js', () => ({ appendPipelineEntry: mocks.appendPipelineEntry }));
vi.mock('../../../lib/tracker-utils.js', () => ({
  resolveGitHubIssue: () => ({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', prefix: 'PAN', number: 1 }),
}));
vi.mock('../../../lib/xbrief/task-state-lock.js', () => ({
  taskStateLockPath: async () => '/tmp/test/lock',
  withTaskStateLock: mocks.withTaskStateLock,
}));

import { registerTaskCommands, runTaskClaim, type TaskClaimDeps, type TaskClaimOptions } from '../task.js';

const item = { id: 'PAN-1-a', title: 'A', status: 'pending', subItems: [] };

function program(): Command {
  const command = new Command().exitOverride();
  registerTaskCommands(command);
  return command;
}

describe('pan task CLI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = undefined;
    mocks.readPlan.mockReturnValue({ plan: { id: 'PAN-1', items: [item], edges: [] } });
    mocks.readContinueState.mockReturnValue({ items: {} });
    mocks.claimItem.mockReturnValue({ status: 'in_progress', claimedBy: 'agent-pan-1' });
    mocks.markItemsDone.mockImplementation(async (_planHome: string, _issue: string, ids: string[]) =>
      Object.fromEntries(ids.map((id) => [id, { status: 'completed', doneAt: 'now' }])));
    mocks.commit.mockResolvedValue({ committed: true, sha: 'abc' });
    mocks.repos.mockReturnValue(null);
    mocks.repoRoots.mockReturnValue(['.']);
  });

  it('registers exactly the nine task verbs', () => {
    expect(program().commands[0].commands.map((command) => command.name())).toEqual([
      'next', 'show', 'claim', 'done', 'push', 'block', 'unblock', 'reopen', 'cancel',
    ]);
  });

  it('claim records the claim in the continue file and commits it', async () => {
    await program().parseAsync(['node', 'pan', 'task', 'claim', 'PAN-1', 'PAN-1-a']);
    expect(mocks.claimItem).toHaveBeenCalledWith('/tmp/test/workspaces/feature-pan-1', 'PAN-1', 'PAN-1-a', expect.any(String));
    expect(mocks.commit).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/tmp/test/workspaces/feature-pan-1' }));
  });

  it.each(['claim', 'done'])('%s refuses the provisional spec of the small path and records nothing (PAN-7326)', async (verb) => {
    mocks.readPlan.mockReturnValue({ plan: { id: 'PAN-1', tags: ['auto-start', 'inline-plan'], items: [item], edges: [] } });
    await program().parseAsync(['node', 'pan', 'task', verb, 'PAN-1', 'PAN-1-a']);
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('run pan plan finalize first'));
    expect(mocks.claimItem).not.toHaveBeenCalled();
    expect(mocks.markItemsDone).not.toHaveBeenCalled();
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it('claim still works on a --plan skip spec, which has only the auto-start tag (PAN-7326)', async () => {
    mocks.readPlan.mockReturnValue({ plan: { id: 'PAN-1', tags: ['auto-start'], items: [item], edges: [] } });
    await program().parseAsync(['node', 'pan', 'task', 'claim', 'PAN-1', 'PAN-1-a']);
    expect(process.exitCode).toBeUndefined();
    expect(mocks.claimItem).toHaveBeenCalledTimes(1);
    expect(mocks.commit).toHaveBeenCalledTimes(1);
  });

  it('done requires the Item trailer and a pushed branch', async () => {
    await program().parseAsync(['node', 'pan', 'task', 'done', 'PAN-1', 'PAN-1-a']);
    expect(mocks.markItemsDone).toHaveBeenCalledWith(
      '/tmp/test/workspaces/feature-pan-1',
      'PAN-1',
      ['PAN-1-a'],
      {
        requirePushed: true,
        repoRoots: ['/tmp/test/workspaces/feature-pan-1'],
        targetBranchByRoot: new Map([['/tmp/test/workspaces/feature-pan-1', 'main']]),
      },
    );
    expect(mocks.commit).toHaveBeenCalled();
    expect(mocks.withTaskStateLock).toHaveBeenCalledTimes(1);
  });

  it('done searches every repository root of a polyrepo workspace', async () => {
    mocks.repoRoots.mockReturnValue(['api', 'web']);

    await program().parseAsync(['node', 'pan', 'task', 'done', 'PAN-1', 'PAN-1-a']);

    expect(mocks.markItemsDone).toHaveBeenCalledWith(
      '/tmp/test/workspaces/feature-pan-1',
      'PAN-1',
      ['PAN-1-a'],
      expect.objectContaining({
        repoRoots: [
          '/tmp/test/workspaces/feature-pan-1/api',
          '/tmp/test/workspaces/feature-pan-1/web',
          '/tmp/test/workspaces/feature-pan-1',
        ],
        targetBranchByRoot: new Map([
          ['/tmp/test/workspaces/feature-pan-1/api', 'master'],
          ['/tmp/test/workspaces/feature-pan-1/web', 'main'],
          ['/tmp/test/workspaces/feature-pan-1', 'trunk'],
        ]),
      }),
    );
  });

  it('done closes several ids with one continue commit', async () => {
    await program().parseAsync(['node', 'pan', 'task', 'done', 'PAN-1', 'PAN-1-a', 'PAN-1-a.ac1', 'PAN-1-a.ac2']);

    expect(mocks.markItemsDone).toHaveBeenCalledTimes(1);
    expect(mocks.markItemsDone).toHaveBeenCalledWith(
      '/tmp/test/workspaces/feature-pan-1',
      'PAN-1',
      ['PAN-1-a', 'PAN-1-a.ac1', 'PAN-1-a.ac2'],
      expect.objectContaining({ requirePushed: true }),
    );
    expect(mocks.commit).toHaveBeenCalledTimes(1);
    expect(mocks.withTaskStateLock).toHaveBeenCalledTimes(1);
    expect(console.log).toHaveBeenCalledWith('PAN-1-a\tcompleted');
    expect(console.log).toHaveBeenCalledWith('PAN-1-a.ac1\tcompleted');
    expect(console.log).toHaveBeenCalledWith('PAN-1-a.ac2\tcompleted');
  });

  it('done --json with several ids prints one array in argument order', async () => {
    const logs: string[] = [];
    vi.mocked(console.log).mockImplementation((message: unknown) => { logs.push(String(message)); });

    await program().parseAsync(['node', 'pan', 'task', 'done', '--json', 'PAN-1', 'PAN-1-a', 'PAN-1-a.ac1', 'PAN-1-a.ac2']);

    const parsed = JSON.parse(logs.join('')) as Array<{ itemId: string }>;
    expect(parsed.map((entry) => entry.itemId)).toEqual(['PAN-1-a', 'PAN-1-a.ac1', 'PAN-1-a.ac2']);
  });

  it('done refuses several ids, names each failing one, and writes nothing', async () => {
    mocks.markItemsDone.mockRejectedValue(new mocks.ItemNotVerifiable('x', [
      { kind: 'missing-trailer', itemIds: ['PAN-1-a.ac1'], reason: 'no commit ... carries the trailer "Item: PAN-1-a.ac1"' },
      { kind: 'missing-trailer', itemIds: ['PAN-1-a.ac2'], reason: 'no commit ... carries the trailer "Item: PAN-1-a.ac2"' },
    ]));
    const errors: string[] = [];
    vi.mocked(console.error).mockImplementation((message: unknown) => { errors.push(String(message)); });

    await program().parseAsync(['node', 'pan', 'task', 'done', 'PAN-1', 'PAN-1-a', 'PAN-1-a.ac1', 'PAN-1-a.ac2']);

    expect(process.exitCode).toBe(1);
    const stderr = errors.join('\n');
    expect(stderr).toContain('2 of 3 items are not done yet');
    expect(stderr).toContain('carries the line "Item: <id>" for: PAN-1-a.ac1, PAN-1-a.ac2');
    expect(stderr).toContain('Nothing was written');
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it('done names an unpushed repository once', async () => {
    mocks.markItemsDone.mockRejectedValue(new mocks.ItemNotVerifiable('x', [
      { kind: 'unpushed', itemIds: ['PAN-1-a', 'PAN-1-a.ac1'], reason: 'the branch in /tmp/x is 1 commit(s) ahead of its upstream — push before completing PAN-1-a, PAN-1-a.ac1' },
    ]));
    const errors: string[] = [];
    vi.mocked(console.error).mockImplementation((message: unknown) => { errors.push(String(message)); });

    await program().parseAsync(['node', 'pan', 'task', 'done', 'PAN-1', 'PAN-1-a', 'PAN-1-a.ac1']);

    const stderr = errors.join('\n');
    expect([...stderr.matchAll(/ahead of its upstream/g)]).toHaveLength(1);
  });

  it.each([
    [['PAN-1-a']],
    [['PAN-1-a', 'PAN-1-a.ac1']],
  ])('done names a missing target branch ref for %j', async (ids: string[]) => {
    mocks.markItemsDone.mockRejectedValue(new mocks.ItemNotVerifiable('x', [
      {
        kind: 'no-base',
        itemIds: ids,
        reason: `cannot tell this issue's commits from the target branch's: no origin/main in /tmp/x — run \`pan sync-main <issue>\` to fetch it before completing ${ids.join(', ')}`,
      },
    ]));
    const errors: string[] = [];
    vi.mocked(console.error).mockImplementation((message: unknown) => { errors.push(String(message)); });

    await program().parseAsync(['node', 'pan', 'task', 'done', 'PAN-1', ...ids]);

    expect(process.exitCode).toBe(1);
    const stderr = errors.join('\n');
    expect(stderr).toContain('no origin/main in /tmp/x');
    expect(stderr).toContain('Nothing was written.');
    expect(stderr).not.toContain('Commit the ');
  });

  it('done processes a repeated id once', async () => {
    await program().parseAsync(['node', 'pan', 'task', 'done', 'PAN-1', 'PAN-1-a', 'PAN-1-a']);

    expect(mocks.markItemsDone).toHaveBeenCalledWith(
      expect.any(String),
      'PAN-1',
      ['PAN-1-a'],
      expect.anything(),
    );
  });

  it('done fails loudly when the continue file cannot be committed', async () => {
    mocks.commit.mockResolvedValue({ committed: false, reason: 'pre-commit hook refused' });
    const errors: string[] = [];
    vi.mocked(console.error).mockImplementation((message: unknown) => { errors.push(String(message)); });

    await program().parseAsync(['node', 'pan', 'task', 'done', 'PAN-1', 'PAN-1-a']);

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('pre-commit hook refused');
  });

  it('done stays silent when there was nothing to commit', async () => {
    mocks.commit.mockResolvedValue({ committed: false, reason: 'nothing to commit' });

    await program().parseAsync(['node', 'pan', 'task', 'done', 'PAN-1', 'PAN-1-a']);

    expect(process.exitCode).toBeUndefined();
  });

  it('done refuses in plain English and writes nothing when git cannot corroborate it', async () => {
    mocks.markItemsDone.mockRejectedValue(new mocks.ItemNotVerifiable('the branch is 2 commit(s) ahead of its upstream'));
    const errors: string[] = [];
    vi.mocked(console.error).mockImplementation((message: unknown) => { errors.push(String(message)); });

    await program().parseAsync(['node', 'pan', 'task', 'done', 'PAN-1', 'PAN-1-a']);

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('is not done yet');
    expect(errors.join('\n')).toContain('Item: PAN-1-a');
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.withTaskStateLock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['block', 'blocked'],
    ['unblock', 'pending'],
    ['reopen', 'pending'],
    ['cancel', 'cancelled'],
  ])('%s writes the item status into the continue file, under the task-state lock', async (verb, status) => {
    await program().parseAsync(['node', 'pan', 'task', verb, 'PAN-1', 'PAN-1-a']);
    expect(mocks.setItemStatus).toHaveBeenCalledWith(expect.any(String), 'PAN-1', 'PAN-1-a', status);
    expect(mocks.withTaskStateLock).toHaveBeenCalledTimes(1);
  });

  it('block --on sets the item blocked, commits, and journals one blocked.declared (PAN-4451)', async () => {
    await program().parseAsync(['node', 'pan', 'task', 'block', 'PAN-1', 'PAN-1-a', '--on', 'PAN-2', '#7']);
    expect(mocks.setItemStatus).toHaveBeenCalledWith(expect.any(String), 'PAN-1', 'PAN-1-a', 'blocked');
    expect(mocks.commit).toHaveBeenCalledTimes(1);
    expect(mocks.appendPipelineEntry).toHaveBeenCalledTimes(1);
    expect(mocks.appendPipelineEntry).toHaveBeenCalledWith('/tmp/test/workspaces/feature-pan-1', {
      type: 'blocked.declared',
      issueId: 'PAN-1',
      source: 'pan-task-block',
      data: { item: 'PAN-1-a', blockers: ['PAN-2', 'eltmon/overdeck#7'] },
    });
    expect(console.log).toHaveBeenCalledWith('PAN-1-a\tblocked\twaits on PAN-2, eltmon/overdeck#7');
  });

  it('block without --on journals nothing and prints the plain status line', async () => {
    await program().parseAsync(['node', 'pan', 'task', 'block', 'PAN-1', 'PAN-1-a']);
    expect(mocks.setItemStatus).toHaveBeenCalledWith(expect.any(String), 'PAN-1', 'PAN-1-a', 'blocked');
    expect(mocks.appendPipelineEntry).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith('PAN-1-a\tblocked');
  });

  it('block --on the blocked issue itself exits 1 and writes nothing', async () => {
    await program().parseAsync(['node', 'pan', 'task', 'block', 'PAN-1', 'PAN-1-a', '--on', 'PAN-1']);
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith('PAN-1 cannot be blocked on itself');
    expect(mocks.setItemStatus).not.toHaveBeenCalled();
    expect(mocks.appendPipelineEntry).not.toHaveBeenCalled();
  });

  it('block --help lists the --on option', () => {
    const block = program().commands[0].commands.find((command) => command.name() === 'block');
    expect(block?.helpInformation()).toContain('--on <refs...>');
  });

  it('reads next and show without writing or taking the task-state lock', async () => {
    await program().parseAsync(['node', 'pan', 'task', 'next', 'PAN-1']);
    await program().parseAsync(['node', 'pan', 'task', 'show', 'PAN-1', 'PAN-1-a']);
    expect(mocks.claimItem).not.toHaveBeenCalled();
    expect(mocks.markItemsDone).not.toHaveBeenCalled();
    expect(mocks.setItemStatus).not.toHaveBeenCalled();
    expect(mocks.withTaskStateLock).not.toHaveBeenCalled();
  });

  describe('ownership and shared interfaces (PAN-7864)', () => {
    const shared = { interfaces: [{ name: 'webhook job key', expects: 'event ID' }] };
    const handler = { id: 'handler', title: 'Handler', status: 'pending', metadata: shared };
    const queue = { id: 'queue', title: 'Queue', status: 'pending', metadata: shared };
    const line = '- Shared interface "webhook job key": event ID. Used by handler, queue.';
    const task = (...args: string[]) => program().parseAsync(['node', 'pan', 'task', ...args]);
    const printed = () => vi.mocked(console.log).mock.calls.map(([text]) => text);

    beforeEach(() => mocks.readPlan.mockReturnValue({ plan: { id: 'PAN-1', title: 'Jobs', items: [handler, queue], edges: [] }, xBRIEFInfo: {} }));

    it('show --brief prints the generated brief', async () => {
      await task('show', 'PAN-1', 'queue', '--brief');
      expect(printed()).toHaveLength(1);
      expect(printed()[0]).toContain('# Active xBRIEF Slice: PAN-1');
      expect(printed()[0]).toContain(`## Ownership and Interfaces\n${line}`);
    });

    it('show refuses --brief together with --json', async () => {
      await task('show', 'PAN-1', 'queue', '--brief', '--json');
      expect(process.exitCode).toBe(1);
      expect(printed()).toEqual([]);
    });

    it('claim prints the lines after the status line, and returns them with --json', async () => {
      await task('claim', 'PAN-1', 'handler');
      expect(printed()).toEqual(['handler\tin_progress', line]);
      vi.mocked(console.log).mockClear();
      await task('claim', 'PAN-1', 'handler', '--json');
      expect(JSON.parse(printed()[0])).toEqual({ itemId: 'handler', status: 'in_progress', claimedBy: 'agent-pan-1', boundaries: [line] });
    });

    it('claim prints what it printed before when the plan has none of the fields', async () => {
      mocks.readPlan.mockReturnValue({ plan: { id: 'PAN-1', items: [item], edges: [] } });
      await task('claim', 'PAN-1', 'PAN-1-a');
      await task('claim', 'PAN-1', 'PAN-1-a', '--json');
      expect(printed()).toEqual([
        'PAN-1-a\tin_progress',
        JSON.stringify({ itemId: 'PAN-1-a', status: 'in_progress', claimedBy: 'agent-pan-1' }, null, 2),
      ]);
    });
  });
});

describe('pan task cancel guard for workflow stages (PAN-6516)', () => {
  const snapshotStages = [
    { id: 'reproduce', title: 'Reproduce the problem', kind: 'plan-item', after: [], approval: null, mandatory: false },
    { id: 'implement', title: 'Implement', kind: 'pipeline', after: ['reproduce'], approval: null, mandatory: true },
  ];
  const pinnedPlan = (resolved: unknown = { stages: snapshotStages }) => ({
    plan: {
      id: 'PAN-1',
      metadata: { workflow: { id: 'fix', version: 1, digest: 'sha256:x', resolved } },
      items: [
        { id: 'repro', title: 'Reproduce', status: 'pending', metadata: { stage: 'reproduce' }, subItems: [] },
        { id: 'build', title: 'Build', status: 'pending', metadata: {}, subItems: [] },
      ],
      edges: [],
    },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = undefined;
    mocks.commit.mockResolvedValue({ committed: true, sha: 'abc' });
    mocks.repos.mockReturnValue(null);
    mocks.repoRoots.mockReturnValue(['.']);
  });

  it('refuses to cancel a stage item of a pinned plan and writes nothing', async () => {
    mocks.readPlan.mockReturnValue(pinnedPlan());
    await program().parseAsync(['node', 'pan', 'task', 'cancel', 'PAN-1', 'repro']);
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      'repro is the workflow\'s "reproduce" stage and cannot be cancelled. Complete it, or return the issue to planning to change the workflow.',
    );
    expect(mocks.setItemStatus).not.toHaveBeenCalled();
    expect(mocks.withTaskStateLock).not.toHaveBeenCalled();
  });

  it('fails closed on a pin without a readable snapshot', async () => {
    mocks.readPlan.mockReturnValue(pinnedPlan('not a snapshot'));
    await program().parseAsync(['node', 'pan', 'task', 'cancel', 'PAN-1', 'repro']);
    expect(process.exitCode).toBe(1);
    expect(mocks.setItemStatus).not.toHaveBeenCalled();
  });

  it('still cancels a non-stage item of a pinned plan, and any item of an unpinned plan', async () => {
    mocks.readPlan.mockReturnValue(pinnedPlan());
    await program().parseAsync(['node', 'pan', 'task', 'cancel', 'PAN-1', 'build']);
    expect(mocks.setItemStatus).toHaveBeenCalledWith(expect.any(String), 'PAN-1', 'build', 'cancelled');

    const unpinned = pinnedPlan();
    delete (unpinned.plan as { metadata?: unknown }).metadata;
    mocks.readPlan.mockReturnValue(unpinned);
    await program().parseAsync(['node', 'pan', 'task', 'cancel', 'PAN-1', 'repro']);
    expect(mocks.setItemStatus).toHaveBeenCalledWith(expect.any(String), 'PAN-1', 'repro', 'cancelled');
    expect(mocks.withTaskStateLock).toHaveBeenCalledTimes(2);
    expect(process.exitCode).toBeUndefined();
  });

  it('still blocks a stage item', async () => {
    mocks.readPlan.mockReturnValue(pinnedPlan());
    await program().parseAsync(['node', 'pan', 'task', 'block', 'PAN-1', 'repro']);
    expect(mocks.setItemStatus).toHaveBeenCalledWith(expect.any(String), 'PAN-1', 'repro', 'blocked');
  });
});

describe('pan task claim refusals (PAN-4339)', () => {
  const itemA = { id: 'PAN-1-a', title: 'A', status: 'pending', metadata: { files_scope: ['src/a/**'] } };
  const itemB = { id: 'PAN-1-b', title: 'B', status: 'pending', metadata: { files_scope: ['src/a/x.ts'] } };
  const itemC = { id: 'PAN-1-c', title: 'C', status: 'pending', metadata: { files_scope: ['src/c/**'] } };

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    mocks.readPlan.mockReturnValue({ plan: { id: 'PAN-1', items: [itemA, itemB, itemC], edges: [] } });
    mocks.commit.mockResolvedValue({ committed: true, sha: 'abc' });
    mocks.claimItem.mockReturnValue({ status: 'in_progress', claimedBy: 'agent-y' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('OVERDECK_CLAIM_ID', 'agent-y');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** Mirrors taskAction's try/catch so a direct call (needed for probe injection) still exercises the same exit contract. */
  async function runClaimAction(itemId: string, options: TaskClaimOptions = {}, deps?: TaskClaimDeps): Promise<void> {
    try {
      await runTaskClaim('PAN-1', itemId, options, deps);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }

  it('refuses a claim held by a live agent, naming the holder, and writes nothing', async () => {
    mocks.readContinueState.mockReturnValue({
      items: { 'PAN-1-a': { status: 'in_progress', claimedBy: 'agent-x' } },
    });
    const errors: string[] = [];
    vi.mocked(console.error).mockImplementation((message: unknown) => { errors.push(String(message)); });

    await runClaimAction('PAN-1-a', {}, { probe: async () => 'alive' });

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('agent-x');
    expect(mocks.claimItem).not.toHaveBeenCalled();
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it('claims for the new holder when the recorded holder is dead', async () => {
    mocks.readContinueState.mockReturnValue({
      items: { 'PAN-1-a': { status: 'in_progress', claimedBy: 'agent-x' } },
    });

    await runClaimAction('PAN-1-a', {}, { probe: async () => 'dead' });

    expect(mocks.claimItem).toHaveBeenCalledWith('/tmp/test/workspaces/feature-pan-1', 'PAN-1', 'PAN-1-a', 'agent-y');
    expect(mocks.commit).toHaveBeenCalled();
  });

  it('refuses an item whose files_scope overlaps a live claim, naming the held item; a disjoint item succeeds', async () => {
    mocks.readContinueState.mockReturnValue({
      items: { 'PAN-1-a': { status: 'in_progress', claimedBy: 'agent-x' } },
    });
    const errors: string[] = [];
    vi.mocked(console.error).mockImplementation((message: unknown) => { errors.push(String(message)); });

    await runClaimAction('PAN-1-b', {}, { probe: async () => 'alive' });
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('PAN-1-a');
    expect(mocks.claimItem).not.toHaveBeenCalled();

    process.exitCode = undefined;
    await runClaimAction('PAN-1-c', {}, { probe: async () => 'alive' });
    expect(mocks.claimItem).toHaveBeenCalledWith('/tmp/test/workspaces/feature-pan-1', 'PAN-1', 'PAN-1-c', 'agent-y');
  });

  it('--steal overrides a live-held refusal and writes a "--steal overrode" stderr line', async () => {
    mocks.readContinueState.mockReturnValue({
      items: { 'PAN-1-a': { status: 'in_progress', claimedBy: 'agent-x' } },
    });
    const errors: string[] = [];
    vi.mocked(console.error).mockImplementation((message: unknown) => { errors.push(String(message)); });

    await runClaimAction('PAN-1-a', { steal: true }, { probe: async () => 'alive' });

    expect(mocks.claimItem).toHaveBeenCalledWith('/tmp/test/workspaces/feature-pan-1', 'PAN-1', 'PAN-1-a', 'agent-y');
    expect(errors.join('\n')).toContain('--steal overrode');
  });
});
