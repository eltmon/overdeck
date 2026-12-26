/**
 * PAN-7326: `pan start` takes the small path for an XS issue without a plan, or
 * on `--plan inline`, and otherwise posts start-planning as before.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../start-constraint-warning.js', () => ({ startConstraintWarning: async () => null }));

const mocks = vi.hoisted(() => {
  const spinner = { text: '', start: vi.fn(), succeed: vi.fn(), fail: vi.fn(), warn: vi.fn(), info: vi.fn() };
  spinner.start.mockReturnValue(spinner);
  return {
    spinner,
    assertCanStartFresh: vi.fn(),
    findIssuePlan: vi.fn(),
    gather: vi.fn(),
    synthesize: vi.fn(),
    projectPath: '',
  };
});

vi.mock('ora', () => ({ default: () => mocks.spinner }));
vi.mock('../../../lib/work-agent-lifecycle.js', () => ({
  getWorkAgentLifecycleState: async (agentId: string) => ({ agentId, isRunning: false, isRunningButStuck: false }),
  assertCanStartFresh: mocks.assertCanStartFresh,
}));
vi.mock('../../../lib/work-agent-conflicts.js', () => ({ describeConflictingWorkAgents: async () => null }));
vi.mock('../../../lib/xbrief/io.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/xbrief/io.js')>()),
  findPlanSync: () => null,
}));
vi.mock('../../../lib/xbrief/issue-plan-lookup.js', () => ({ findIssuePlan: mocks.findIssuePlan }));
vi.mock('../../../lib/agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/agents.js')>()),
  getAgentState: () => null,
}));
vi.mock('../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: () => ({ projectKey: 'overdeck', projectName: 'overdeck', projectPath: mocks.projectPath, linearTeam: 'PAN' }),
  getProjectSync: () => null,
  findProjectByPath: () => null,
  listProjectsSync: () => [],
}));
vi.mock('../../../lib/planning/inline-plan.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/planning/inline-plan.js')>()),
  gatherInlineFacts: mocks.gather,
}));
vi.mock('../../../lib/xbrief/auto-synthesize.js', () => ({ writeAutoStartXBrief: mocks.synthesize }));
vi.mock('../../../lib/cloister/merge-agent.js', () => ({ syncMainIntoWorkspace: async () => ({ success: true, alreadyUpToDate: true }) }));
vi.mock('../../../lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/tracker-utils.js')>()),
  resolveGitHubIssue: () => ({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', prefix: 'PAN', number: 77 }),
}));
vi.mock('../../../lib/github-quota/run-gh.js', () => ({ runGh: async () => ({ stdout: JSON.stringify({ title: 'Fix it', body: 'B', url: 'u' }) }) }));

import { issueCommand } from '../start.js';
import type { InlineFacts } from '../../../lib/planning/inline-plan.js';

const FACTS: InlineFacts = {
  requested: false, size: 'XS', backlogPlanning: 'auto', labels: [],
  remote: false, swarmActive: false, deft: false, spansProjects: false, operatorPush: false,
};
const fetchMock = vi.fn();
let root: string;

const startPlanning = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/start-planning'));
const infos = () => mocks.spinner.info.mock.calls.map(([line]) => String(line));
const start = (options: Record<string, unknown>) =>
  issueCommand('PAN-77', { model: '', local: true, ...options } as never).catch((error: Error) => error.message);
const facts = (change: Partial<InlineFacts>) =>
  mocks.gather.mockImplementation(async (input: { explicit: boolean }) => ({ ...FACTS, ...change, requested: input.explicit }));

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'start-inline-')));
  mocks.projectPath = root;
  vi.clearAllMocks();
  mocks.spinner.start.mockReturnValue(mocks.spinner);
  mocks.findIssuePlan.mockResolvedValue(null);
  mocks.assertCanStartFresh.mockResolvedValue(undefined);
  mocks.synthesize.mockImplementation(() => { throw new Error('__synthesized__'); });
  facts({});
  fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({ error: 'planning refused in test' }) });
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv('OVERDECK_AGENT_STARTED_BY', '');
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`__exit__:${code}`); }) as never);
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe('pan start on the small path (PAN-7326)', () => {
  it('says it would start an unplanned XS issue on the small path, and starts nothing on --dry-run (ac1)', async () => {
    await start({ dryRun: true });
    expect(infos()).toEqual(['Would start PAN-77 on the small path (backlog size XS): one session plans and builds']);
    expect(startPlanning()).toHaveLength(0);
    expect(mocks.assertCanStartFresh).not.toHaveBeenCalled();
  });

  it('posts start-planning for --plan auto and asks for no facts (ac2)', async () => {
    await start({ plan: 'auto' });
    expect(startPlanning()).toHaveLength(1);
    expect(mocks.gather).not.toHaveBeenCalled();
  });

  it('starts a planner for an automatic start of another size, and says why', async () => {
    facts({ size: 'M', labels: 'not-read' });
    await start({});
    expect(startPlanning()).toHaveLength(1);
    expect(infos()[0]).toBe('A planner plans PAN-77 first: its backlog size is M, not XS.');
  });

  it('exits 1 for --plan inline on an issue with a critic label, and names the label (ac3)', async () => {
    facts({ labels: ['architecture'] });
    const outcome = await start({ plan: 'inline' });
    expect(outcome === '__exit__:1' || process.exitCode === 1).toBe(true);
    expect(mocks.spinner.fail).toHaveBeenCalledWith(expect.stringContaining('label "architecture"'));
    expect(startPlanning()).toHaveLength(0);
    expect(mocks.synthesize).not.toHaveBeenCalled();
  });

  it('asks nothing when the issue has a plan', async () => {
    mocks.findIssuePlan.mockResolvedValue('/some/spec.xbrief.json');
    await start({ plan: 'inline', dryRun: true });
    expect(mocks.gather).not.toHaveBeenCalled();
  });

  it.each([['inline', true], ['skip', false]])('--plan %s writes the auto-start spec with inline: %s', async (plan, inline) => {
    const workspace = join(root, 'workspaces', 'feature-pan-77');
    mkdirSync(workspace, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: workspace, stdio: 'pipe' });
    git('init', '-q', '-b', 'feature/pan-77');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    await start({ plan });
    expect(mocks.synthesize).toHaveBeenCalledWith(workspace, expect.objectContaining({ title: 'Fix it' }), { inline });
    expect(startPlanning()).toHaveLength(0);
  });
});
