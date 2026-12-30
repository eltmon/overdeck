/**
 * PAN-7324: the PRD, plan, tasks and criteria of an issue come from its
 * workspace, then the local folder, then origin's default branch, and a plan last
 * from the issue's own branch (PAN-8011). Real temp git repos: the local folder has fetched origin and is behind it.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({ projectPath: '' }));
vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  resolveProjectFromIssueSync: () => ({ projectKey: 'test', projectName: 'test', projectPath: env.projectPath }),
}));

import { _resetBranchPlansForTests, readBranchPlan } from '../../xbrief/branch-plan.js';
import { _resetOriginSpecsForTests } from '../../xbrief/origin-plans.js';
import { readIssuePlan, readIssuePrd } from '../issue-documents.js';
import { getIssuePrd, getIssueTasks } from '../issue-reads.js';
import { getPlanningState } from '../planning-sessions.js';

const SPEC = '.pan/specs/2026-12-24-PAN-7-plan.xbrief.json';
const CONTINUE = '.pan/continues/PAN-7.xbrief.json';
const PRD = '.pan/drafts/pan-7.md';
const spec = (title: string) => JSON.stringify({
  xBRIEFInfo: { version: '0.8', created: '2026-12-24T00:00:00Z' },
  plan: {
    id: 'pan-7', title, status: 'proposed', edges: [],
    items: [{ id: 'a', title: 'A', status: 'pending', items: [{ id: 'a.ac1', title: 'A works', status: 'pending', metadata: { kind: 'acceptance_criterion' } }] }],
  },
});
const DONE = JSON.stringify({ version: '1', issueId: 'PAN-7', items: {
  a: { status: 'completed', doneAt: '2026-12-24T10:00:00Z', evidence: { kind: 'commit', sha: 'abc', repoRoot: '/ws', pushed: true } },
  'a.ac1': { status: 'completed' },
} });

let root: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

function write(base: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    writeFileSync(join(base, rel), content, 'utf8');
  }
}

/** Another machine merges the files to main. The local folder fetches them and stays behind. */
function mergeOnOrigin(files: Record<string, string>): void {
  const other = join(root, 'other');
  git(root, 'clone', '-q', 'origin.git', 'other');
  write(other, files);
  git(other, 'add', '-A');
  git(other, 'commit', '-q', '-m', 'merged');
  git(other, 'push', '-q', 'origin', 'main');
  git(env.projectPath, 'fetch', '-q', 'origin');
}

async function body(program: Effect.Effect<unknown, unknown, never>): Promise<Record<string, unknown>> {
  const response = await Effect.runPromise(program) as { body: { body: Uint8Array } };
  return JSON.parse(new TextDecoder().decode(response.body.body)) as Record<string, unknown>;
}

beforeEach(() => {
  _resetOriginSpecsForTests();
  _resetBranchPlansForTests();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'issue-documents-')));
  env.projectPath = join(root, 'project');
  writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Test\n\temail = test@overdeck.local\n[commit]\n\tgpgsign = false\n');
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(root, 'init', '-q', '-b', 'main', 'project');
  git(env.projectPath, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(env.projectPath, 'remote', 'add', 'origin', join(root, 'origin.git'));
  git(env.projectPath, 'push', '-q', '-u', 'origin', 'main');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('a finished issue without a workspace, with a local folder that is behind', () => {
  it('finds the PRD, plan, tasks and criteria on origin and says so', async () => {
    mergeOnOrigin({ [SPEC]: spec('Merged'), [CONTINUE]: DONE, [PRD]: '# Merged PRD\n' });

    expect(await body(getIssuePrd('PAN-7'))).toEqual({
      hasPrd: true, content: '# Merged PRD\n', path: `origin/main:${PRD}`, status: 'draft', format: 'pan-draft', readFrom: 'origin',
    });
    const plan = await readIssuePlan(env.projectPath, 'PAN-7');
    expect(plan).toMatchObject({ readFrom: 'origin', path: `origin/main:${SPEC}`, doc: { plan: { title: 'Merged' } } });
    expect(plan?.doc.plan.items[0]).toMatchObject({ status: 'completed', items: [{ id: 'a.ac1', status: 'completed' }] });
    expect(await plan?.readText()).toBe(spec('Merged'));

    const tasks = await body(getIssueTasks('PAN-7') as never);
    expect(tasks).toMatchObject({ count: 1, readFrom: 'origin', tasks: [{ id: 'a', status: 'completed', evidence: { kind: 'commit' } }] });
    // The work arrived with the merge: nothing waits for a push.
    expect((tasks.tasks as object[])[0]).not.toHaveProperty('notPushed');
    expect(await body(getPlanningState('PAN-7') as never)).toMatchObject({ hasPlan: true, hasTasks: true, planningComplete: true, readFrom: 'origin' });
  });

  it('answers that nothing exists when origin has nothing either', async () => {
    expect(await readIssuePlan(env.projectPath, 'PAN-7')).toBeNull();
    expect(await readIssuePrd(env.projectPath, 'PAN-7')).toBeNull();
    expect(await body(getPlanningState('PAN-7') as never)).toMatchObject({ hasPlan: false, hasTasks: false, readFrom: null });
  });
});

/** The files are committed on the issue's branch alone, as `pan plan finalize` leaves them without a workspace. */
function commitOnBranch(files: Record<string, string>): void {
  git(env.projectPath, 'switch', '-q', '-c', 'feature/pan-7');
  write(env.projectPath, files);
  git(env.projectPath, 'add', '-A');
  git(env.projectPath, 'commit', '-q', '-m', 'plan');
  git(env.projectPath, 'switch', '-q', 'main');
}

describe('a planned issue without a workspace, whose plan is on its branch only', () => {
  it('finds the plan and the tasks there and says so', async () => {
    commitOnBranch({ [SPEC]: spec('Branch'), [CONTINUE]: DONE });
    const found = await readBranchPlan(env.projectPath, 'PAN-7');
    const plan = await readIssuePlan(env.projectPath, 'PAN-7');
    expect(plan).toMatchObject({ readFrom: 'branch', path: `feature/pan-7:${SPEC}`, doc: { plan: { title: 'Branch', items: [{ status: 'completed' }] } } });
    expect(await plan?.readText()).toBe(found.kind === 'found' && found.plan.text);
    expect(await body(getIssueTasks('PAN-7') as never)).toMatchObject({ count: 1, readFrom: 'branch', tasks: [{ id: 'a', status: 'completed' }] });
    expect(await body(getPlanningState('PAN-7') as never)).toMatchObject({ hasPlan: true, hasTasks: true, readFrom: 'branch' });
  });
});

describe('the order of the places', () => {
  it('takes the branch last', async () => {
    commitOnBranch({ [SPEC]: spec('Branch') });
    mergeOnOrigin({ [SPEC]: spec('Origin') });
    expect(await readIssuePlan(env.projectPath, 'PAN-7')).toMatchObject({ readFrom: 'origin', doc: { plan: { title: 'Origin' } } });
    write(env.projectPath, { [SPEC]: spec('Local') });
    expect(await readIssuePlan(env.projectPath, 'PAN-7')).toMatchObject({ readFrom: 'local', doc: { plan: { title: 'Local' } } });
  });

  it('takes the workspace, then the local folder, then origin', async () => {
    mergeOnOrigin({ [SPEC]: spec('Origin'), [PRD]: 'Origin PRD' });
    write(env.projectPath, { [SPEC]: spec('Local'), [PRD]: 'Local PRD' });
    expect(await readIssuePlan(env.projectPath, 'PAN-7')).toMatchObject({ readFrom: 'local', doc: { plan: { title: 'Local' } } });
    expect(await readIssuePrd(env.projectPath, 'PAN-7')).toMatchObject({ readFrom: 'local', content: 'Local PRD' });

    write(join(env.projectPath, 'workspaces', 'feature-pan-7'), { [SPEC]: spec('Workspace'), [PRD]: 'Workspace PRD' });
    expect(await readIssuePlan(env.projectPath, 'PAN-7')).toMatchObject({ readFrom: 'workspace', doc: { plan: { title: 'Workspace' } } });
    expect(await readIssuePrd(env.projectPath, 'PAN-7')).toMatchObject({ readFrom: 'workspace', content: 'Workspace PRD' });
  });
});
