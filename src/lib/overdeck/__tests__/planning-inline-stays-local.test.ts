/**
 * PAN-8059: the small path in a project with `push_policy: never`. Finalizes with the agent's own verb,
 * then claims and closes the item, against real git: the plan goes to the local plan store and nothing
 * of it enters the repository.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// projects.ts reads OVERDECK_HOME when it loads.
const home = await vi.hoisted(async () => {
  const { mkdtempSync, realpathSync, writeFileSync: write } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = realpathSync(mkdtempSync(`${tmpdir()}/planning-inline-local-`));
  process.env.OVERDECK_HOME = dir;
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  });
  write(`${dir}/projects.yaml`, `projects:\n  demo:\n    name: demo\n    path: ${dir}/demo\n    issue_prefix: DEMO\n    push_policy: never\n`);
  return dir;
});

const exits = vi.hoisted(() => [] as number[]);
vi.mock('../../../cli/exit.js', () => ({ exitCli: async (code: number) => { exits.push(code); } }));
vi.mock('../../cloister/auto-merge-eligibility.js', () => ({ defaultGetIssueLabels: async () => [] }));
vi.mock('../../jev/client.js', () => ({ assess: async () => ({ status: 'unavailable', reason: 'disabled' }) }));
vi.mock('../../activity-logger.js', () => ({ emitActivityEntry: vi.fn(), emitActivityTts: vi.fn(), emitFinalFailure: vi.fn(async () => true) }));
vi.mock('../../agent-enrichment.js', () => ({ countPendingAskUserQuestionsForAgent: async () => 0 }));
vi.mock('../../remote/remote-agents.js', () => ({ loadRemoteAgentState: () => null }));
vi.mock('../../../dashboard/server/routes/agents.js', () => ({ invalidateAgentsCache: vi.fn() }));
vi.mock('../../../dashboard/server/services/issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ patchIssue: vi.fn() }) }));
vi.mock('../../../dashboard/server/services/agent-projection.js', () => ({ saveAgentStateAndEmitEvent: vi.fn() }));
vi.mock('../../planning/plan-critique-io.js', () => ({ applyCritiqueGateForPromotion: async () => ({ ok: true, result: { ok: true, kind: 'not-required' } }), isPlanFlagged: async () => false, loadCritiqueGateInput: vi.fn() }));
vi.mock('../../planning/spawn-planning-session.js', () => ({ resolveAutoSpawnOnFinalize: async () => false }));

import { completePlanningForIssue } from '../planning-promotion.js';
import { runTaskClaim, runTaskDone } from '../../../cli/commands/task.js';
import { planFinalizeCommand } from '../../../cli/commands/plan-finalize.js';
import { decideInlinePlanning, gatherInlineFacts, inlinePlanPending } from '../../planning/inline-plan.js';
import { writeAutoStartXBrief } from '../../xbrief/auto-synthesize.js';
import { localPlanContinuePath, localPlanSpecPath } from '../../xbrief/local-plan-store.js';

const ISSUE = 'DEMO-1';
const project = join(home, 'demo');
const ws = join(project, 'workspaces', 'feature-demo-1');
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

const DRAFT = {
  xBRIEFInfo: { version: '0.8', created: '2026-01-01T00:00:00Z' },
  plan: {
    id: 'demo-1', title: 'Real plan', status: 'proposed', tags: ['inline-plan'], edges: [],
    metadata: { docsJustification: 'Fixture: no documented surface changes' },
    items: [{
      id: 'fix-label', title: 'Fix the label', status: 'pending',
      narrative: { Action: 'Change the named function so that it returns the right value' },
      metadata: { requiresInspection: false, files_scope: ['src/label.ts'], files_scope_confidence: 'high', readiness: 'ready' },
      subItems: [1, 2].map((n) => ({ id: `fix-label.ac${n}`, title: `Given input ${n}, it returns the value`, status: 'pending', metadata: { kind: 'acceptance_criterion' } })),
    }],
  },
};

beforeAll(async () => {
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
  // The dashboard's complete-planning route, in this process.
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    const response = await completePlanningForIssue({
      request: {}, id: ISSUE, body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      eventStore: { append: vi.fn(() => Effect.void) },
      linear: { getIssue: () => Effect.succeed(null) },
      lifecycle: { removeLabel: vi.fn(() => Effect.void), addLabel: vi.fn(() => Effect.void), transitionTo: vi.fn(() => Effect.void) },
    });
    return new Response(new TextDecoder().decode((response.body as { body?: Uint8Array }).body), { status: response.status });
  }));
  mkdirSync(project, { recursive: true });
  git(project, 'init', '-q', '-b', 'main');
  writeFileSync(join(project, '.gitignore'), '.overdeck/\nworkspaces/\n');
  git(project, 'add', '.');
  git(project, 'commit', '-q', '-m', 'seed');
  git(project, 'worktree', 'add', '-q', '-b', 'feature/demo-1', ws, 'main');
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('the small path with push_policy: never', () => {
  it('plans, claims and closes the item, and git holds only the work', async () => {
    const facts = await gatherInlineFacts({ issueId: ISSUE, projectRoot: project, explicit: true, remote: false, swarmActive: false });
    expect(facts.pushRefusal).toBeNull();
    expect(decideInlinePlanning(facts)).toEqual({ use: true, reason: '--plan inline' });

    await Effect.runPromise(writeAutoStartXBrief(ws, { issueId: ISSUE, title: 'Fix the label' }, { inline: true }));
    expect(await inlinePlanPending(ws)).toBe(true);
    mkdirSync(join(ws, '.overdeck'), { recursive: true });
    writeFileSync(join(ws, '.overdeck', 'spec.vbrief.json'), JSON.stringify(DRAFT, null, 2));

    // The verb takes the small path only for the issue's own work agent.
    vi.stubEnv('OVERDECK_AGENT_ID', 'agent-demo-1');
    await planFinalizeCommand({ workspace: ws, issue: ISSUE });

    expect(exits.filter((code) => code !== 0), vi.mocked(console.error).mock.calls.join('\n')).toEqual([]);
    expect(json(localPlanSpecPath(ISSUE))).toMatchObject({ status: 'active', plan: { title: 'Real plan', status: 'running', items: [{ id: 'fix-label' }] } });
    expect(json(localPlanSpecPath(ISSUE)).plan.tags ?? []).not.toContain('inline-plan');
    expect(await inlinePlanPending(ws)).toBe(false);
    expect(git(ws, 'status', '--porcelain')).toBe('');
    expect(git(ws, 'rev-parse', 'HEAD')).toBe(git(project, 'rev-parse', 'main'));

    await runTaskClaim(ISSUE, 'fix-label', {});
    mkdirSync(join(ws, 'src'), { recursive: true });
    writeFileSync(join(ws, 'src', 'label.ts'), 'export const label = "right";\n');
    git(ws, 'add', 'src/label.ts');
    const ids = ['fix-label', 'fix-label.ac1', 'fix-label.ac2'];
    git(ws, 'commit', '-q', '-m', `Fix the label\n\n${ids.map((id) => `Item: ${id}`).join('\n')}`);
    await runTaskDone(ISSUE, ids, {});

    const items = json(localPlanContinuePath(ISSUE));
    for (const id of ids) expect(JSON.stringify(items)).toContain(id);
    expect(git(ws, 'status', '--porcelain')).toBe('');
    expect(git(ws, 'rev-list', '--count', 'main..HEAD')).toBe('1');
    expect(git(ws, 'show', '--name-only', '--format=', 'HEAD')).toBe('src/label.ts');
  });
});
