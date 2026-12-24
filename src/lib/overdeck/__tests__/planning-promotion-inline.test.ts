/**
 * PAN-7326: a work agent finalizes its own plan once. Runs complete-planning
 * against real git: a registered checkout with a linked worktree per issue, and
 * a polyrepo project whose plan home is a member repository.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// projects.ts reads OVERDECK_HOME when it loads.
const home = await vi.hoisted(async () => {
  const { mkdtempSync, realpathSync, writeFileSync: write } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = realpathSync(mkdtempSync(`${tmpdir()}/planning-inline-`));
  process.env.OVERDECK_HOME = dir;
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  });
  write(`${dir}/projects.yaml`, `projects:
  demo:
    name: demo
    path: ${dir}/demo
    issue_prefix: DEMO
  poly:
    name: poly
    path: ${dir}/poly
    issue_prefix: POLY
    pan_records:
      repo: infra
    workspace:
      type: polyrepo
      repos:
        - name: api
          path: api
        - name: infra
          path: infra
`);
  return dir;
});
const world = vi.hoisted(() => ({ autoSpawnConsent: false }));

const exits = vi.hoisted(() => [] as number[]);
vi.mock('../../../cli/exit.js', () => ({ exitCli: async (code: number) => { exits.push(code); } }));
vi.mock('../../jev/client.js', () => ({ assess: async () => ({ status: 'unavailable', reason: 'disabled' }) }));
vi.mock('../../activity-logger.js', () => ({ emitActivityEntry: vi.fn(), emitActivityTts: vi.fn(), emitFinalFailure: vi.fn(async () => true) }));
vi.mock('../../agent-enrichment.js', () => ({ countPendingAskUserQuestionsForAgent: async () => 0 }));
vi.mock('../../remote/remote-agents.js', () => ({ loadRemoteAgentState: () => null }));
vi.mock('../../../dashboard/server/routes/agents.js', () => ({ invalidateAgentsCache: vi.fn() }));
vi.mock('../../../dashboard/server/services/issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ patchIssue: vi.fn() }) }));
vi.mock('../../../dashboard/server/services/agent-projection.js', () => ({ saveAgentStateAndEmitEvent: vi.fn() }));
vi.mock('../../planning/plan-critique-io.js', () => ({ applyCritiqueGateForPromotion: async () => ({ ok: true, result: { ok: true, kind: 'not-required' } }), isPlanFlagged: async () => false, loadCritiqueGateInput: vi.fn() }));
vi.mock('../../planning/spawn-planning-session.js', () => ({ resolveAutoSpawnOnFinalize: async () => world.autoSpawnConsent }));
vi.mock('../../agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/liveness.js')>()),
  isAlive: async () => ({ alive: true }),
}));
vi.mock('../../terminal-backends/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../terminal-backends/launch.js')>()),
  agentPaneExists: async () => false,
  closeAgentPane: vi.fn(async () => undefined),
}));

import { completePlanningForIssue } from '../planning-promotion.js';
import { inlineFinalizeAllowed } from '../planning-inline.js';
import { planFinalizeCommand } from '../../../cli/commands/plan-finalize.js';
import { handleSelfCli } from '../../../dashboard/server/routes/self-cli.js';
import { createSelfJobs } from '../../../dashboard/server/services/self-jobs.js';
import { closeAgentPane } from '../../terminal-backends/launch.js';
import { resolvePlanReference } from '../../cloister/plan-integrity-run.js';
import { readPipelineJournal } from '../../cloister/pipeline-journal.js';
import { inlinePlanPending } from '../../planning/inline-plan.js';
import { writeAutoStartXBrief } from '../../xbrief/auto-synthesize.js';
import type { XBriefDocument } from '../../xbrief/types.js';

const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response('{"success":true}', { status: 200 }));
let number = 0;
let issue: string;
let ws: string;
let planHome: string;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

function seed(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, '.gitignore'), '.overdeck/\nworkspaces/\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'seed');
}

function draft(items: number, metadata: Record<string, unknown> = {}, tags: string[] = []): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.8', created: '2026-01-01T00:00:00Z' },
    plan: {
      id: issue.toLowerCase(), title: 'Real plan', status: 'proposed', tags, edges: [], metadata: { docsJustification: 'Fixture: no documented surface changes', ...metadata },
      items: Array.from({ length: items }, (_, i) => ({
        id: `item-${i}`, title: `Change ${i}`, status: 'pending',
        narrative: { Action: 'Change the named function so that it returns the right value' },
        metadata: { requiresInspection: false, files_scope: [`src/f${i}.ts`], files_scope_confidence: 'high', readiness: 'ready' },
        subItems: [1, 2].map((n) => ({ id: `item-${i}.ac${n}`, title: `Given input ${n}, it returns the value`, status: 'pending', metadata: { kind: 'acceptance_criterion' } })),
      })),
    },
  } as unknown as XBriefDocument;
}

function writeDraft(doc: XBriefDocument): void {
  mkdirSync(join(ws, '.overdeck'), { recursive: true });
  writeFileSync(join(ws, '.overdeck', 'spec.vbrief.json'), JSON.stringify(doc, null, 2));
}

async function finalize(body: Record<string, unknown> = { inline: true, noPrd: true }): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await completePlanningForIssue({
    request: {}, id: issue, body,
    eventStore: { append: vi.fn(() => Effect.void) },
    linear: { getIssue: () => Effect.succeed(null) },
    lifecycle: { removeLabel: vi.fn(() => Effect.void), addLabel: vi.fn(() => Effect.void), transitionTo: vi.fn(() => Effect.void) },
  });
  const payload = response.body as { body?: Uint8Array };
  return { status: response.status, json: JSON.parse(new TextDecoder().decode(payload.body)) as Record<string, unknown> };
}

const stage = (dir: string, path: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), 'x\n');
  git(dir, 'add', path);
};

/** Everything a promotion could write, to prove that a refusal wrote nothing. */
const snapshot = () => ({
  head: git(planHome, 'rev-parse', 'HEAD'),
  status: git(planHome, 'status', '--porcelain'),
  specs: readdirSync(join(planHome, '.pan', 'specs')).map((name) => readFileSync(join(planHome, '.pan', 'specs', name), 'utf8')),
  journal: readPipelineJournal(ws).length,
});

beforeAll(() => {
  vi.stubGlobal('fetch', fetchMock);
  seed(join(home, 'demo'));
  seed(join(home, 'poly', 'api'));
  seed(join(home, 'poly', 'infra'));
});
afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(async () => {
  vi.clearAllMocks();
  fetchMock.mockImplementation(async () => new Response('{"success":true}', { status: 200 }));
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
  world.autoSpawnConsent = false;
  number += 1;
  issue = `DEMO-${number}`;
  ws = join(home, 'demo', 'workspaces', `feature-demo-${number}`);
  planHome = ws;
  git(join(home, 'demo'), 'worktree', 'add', '-q', '-b', `feature/demo-${number}`, ws, 'main');
  await Effect.runPromise(writeAutoStartXBrief(ws, { issueId: issue, title: 'Fix the label' }, { inline: true }));
});

describe('complete-planning for a work agent that planned its own issue (PAN-7326)', () => {
  it('commits one active, running spec without the tag, under a trailer plan-integrity accepts (ac1, ac5)', async () => {
    writeDraft(draft(1, {}, ['inline-plan', 'ui']));

    expect(await finalize()).toMatchObject({ status: 200, json: { success: true, message: 'Plan finalized; the work agent continues' } });

    const specs = git(ws, 'ls-tree', '-r', '--name-only', 'HEAD', '--', '.pan/specs/').split('\n');
    expect(specs).toHaveLength(1);
    const committed = JSON.parse(git(ws, 'show', `HEAD:${specs[0]}`)) as XBriefDocument & { status: string };
    expect(committed).toMatchObject({ status: 'active', plan: { status: 'running', title: 'Real plan', tags: ['ui'] } });
    expect(git(ws, 'log', '-1', '--format=%B')).toMatch(/^Plan-Finalized: [0-9a-f]{64}$/m);
    expect(git(ws, 'status', '--porcelain', '--', '.pan/specs')).toBe('');
    expect(await resolvePlanReference(ws, issue, 'main')).toMatchObject({ kind: 'trailer', sha: git(ws, 'rev-parse', 'HEAD') });
  });

  it('starts no agent and closes no session, even with an old auto-start consent (ac2)', async () => {
    world.autoSpawnConsent = true;
    writeDraft(draft(1));

    const { json } = await finalize({ inline: true, noPrd: true, skipKill: false });

    expect(json).toMatchObject({ success: true });
    expect(json.workAgentSpawned).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(closeAgentPane).not.toHaveBeenCalled();
    expect(readPipelineJournal(ws).filter((entry) => entry.type === 'planning.finalized')).toMatchObject([
      { source: 'complete-planning', data: { agentId: `agent-${issue.toLowerCase()}` } },
    ]);
  });

  it('refuses a second inline finalize with 409 and changes nothing (ac3)', async () => {
    writeDraft(draft(1));
    expect(await inlineFinalizeAllowed(issue, { inline: true })).toBe(true);
    expect((await finalize()).status).toBe(200);
    expect(await inlinePlanPending(ws)).toBe(false);
    const before = snapshot();
    writeDraft(draft(2));

    expect(await finalize()).toEqual({ status: 409, json: { error: `The plan of ${issue} is already finalized` } });
    expect(await inlineFinalizeAllowed(issue, { inline: true })).toBe(false);
    expect(snapshot()).toEqual(before);
  });

  it('needs a PRD above the limit, whatever noPrd says, and accepts the plan with one (ac4)', async () => {
    writeDraft(draft(4));
    const before = snapshot();
    expect(await finalize()).toMatchObject({ status: 422, json: { error: expect.stringContaining('PRD-first gate') } });
    expect(snapshot()).toEqual(before);

    mkdirSync(join(ws, '.pan', 'drafts'), { recursive: true });
    writeFileSync(join(ws, '.pan', 'drafts', `${issue.toLowerCase()}.md`), Array.from({ length: 25 }, (_, i) => `Line ${i} of the brief.`).join('\n'));
    expect((await finalize()).status).toBe(200);
  });

  it('refuses a workflow that needs an operator to start the work (ac4)', async () => {
    writeDraft(draft(1, { workflow: { id: 'feature', version: 1 } }));
    const doc = JSON.parse(readFileSync(join(ws, '.overdeck', 'spec.vbrief.json'), 'utf8')) as XBriefDocument;
    doc.plan.items[0]!.metadata!.stage = 'design';
    writeDraft(doc);
    git(join(home, 'demo'), 'update-ref', 'refs/remotes/origin/main', 'main');
    const before = snapshot();
    expect(await finalize()).toMatchObject({ status: 409, json: { error: expect.stringContaining('needs an operator to start the work') } });
    expect(snapshot()).toEqual(before);
  });

  it('refuses a staged source file by name and writes nothing (ac4)', async () => {
    writeDraft(draft(1));
    stage(ws, 'src/other.ts');
    const before = snapshot();
    expect(await finalize()).toMatchObject({ status: 409, json: { error: expect.stringContaining('src/other.ts') } });
    expect(snapshot()).toEqual(before);
  });

  it('keeps the plan provisional when the commit fails, so the same agent can finalize again', async () => {
    writeDraft(draft(1));
    const lock = join(git(ws, 'rev-parse', '--absolute-git-dir'), 'index.lock');
    writeFileSync(lock, '');
    const head = git(ws, 'rev-parse', 'HEAD');

    expect(await finalize()).toMatchObject({ status: 500, json: { error: expect.stringContaining('index.lock') } });
    expect(await inlinePlanPending(ws)).toBe(true);
    expect(git(ws, 'rev-parse', 'HEAD')).toBe(head);
    expect(readPipelineJournal(ws).some((entry) => entry.type === 'planning.finalized')).toBe(false);

    rmSync(lock);
    expect((await finalize()).status).toBe(200);
    expect(await resolvePlanReference(ws, issue, 'main')).toMatchObject({ kind: 'trailer' });
  });

  it('takes an isolated work agent from the forwarded verb to the committed plan, once', async () => {
    writeDraft(draft(1));
    const agentId = `agent-${issue.toLowerCase()}`;
    fetchMock.mockImplementation(async (_url: unknown, init?: RequestInit) => {
      const { status, json } = await finalize(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(json), { status });
    });
    // The job as the server runs it: the command with the environment and folder the job gets.
    const jobs = createSelfJobs({
      runner: async (job) => {
        exits.length = 0;
        for (const name of ['OVERDECK_AGENT_ID', 'OVERDECK_ISSUE_ID', 'OVERDECK_DASHBOARD_URL']) vi.stubEnv(name, job.env[name]);
        const flag = job.args.find((arg) => arg.startsWith('--issue='));
        await planFinalizeCommand({ workspace: job.cwd, issue: flag?.slice('--issue='.length) });
        vi.unstubAllEnvs();
        return { exitCode: exits[0] ?? 0, signal: null, timedOut: false, stdout: '', stderr: '', error: null };
      },
    });
    const run = () => handleSelfCli(
      { kind: 'token', tokenId: 't', scopes: ['operate'], agentId, agentKind: 'agent', role: 'work' },
      { argv: ['plan', 'finalize'] },
      undefined,
      { jobs, caller: { getAgentState: () => ({ workspace: ws, issueId: issue }), getConversationByName: () => null } },
    );

    expect(await run()).toMatchObject({ status: 200, body: { status: 'done', exitCode: 0 } });
    expect(await resolvePlanReference(ws, issue, 'main')).toMatchObject({ kind: 'trailer' });
    const before = snapshot();
    expect(await run()).toMatchObject({ status: 200, body: { status: 'done', exitCode: 1 } });
    expect(snapshot()).toEqual(before);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses the provisional spec itself when no draft was written', async () => {
    expect(await finalize()).toMatchObject({ status: 422, json: { error: expect.stringContaining('only a provisional spec') } });
  });

  it("keeps today's proposed spec for a finalize that is not inline", async () => {
    writeDraft(draft(1));
    expect(await inlineFinalizeAllowed(issue, { noPrd: true })).toBe(false);
    expect((await finalize({ noPrd: true, skipKill: true })).status).toBe(200);
    const name = readdirSync(join(ws, '.pan', 'specs'))[0]!;
    expect(JSON.parse(git(ws, 'show', `HEAD:.pan/specs/${name}`))).toMatchObject({ status: 'proposed', plan: { status: 'proposed' } });
  });
});

describe('a polyrepo issue whose plan home is a member repository (PAN-7326)', () => {
  beforeEach(async () => {
    issue = `POLY-${number}`;
    ws = join(home, 'poly', 'workspaces', `feature-poly-${number}`);
    planHome = join(ws, 'infra');
    for (const repo of ['api', 'infra']) git(join(home, 'poly', repo), 'worktree', 'add', '-q', '-b', `feature/poly-${number}`, join(ws, repo), 'main');
    writeFileSync(join(ws, '.gitignore'), 'api/\ninfra/\n.overdeck/\n');
    git(ws, 'init', '-q', '-b', 'main');
    git(ws, 'add', '.');
    git(ws, 'commit', '-q', '-m', 'wrapper');
    await Effect.runPromise(writeAutoStartXBrief(ws, { issueId: issue, title: 'Fix the label' }, { inline: true }));
    writeDraft(draft(1));
  });

  it('refuses a source file staged in the plan home, which the spec commit would take', async () => {
    stage(planHome, 'deploy.yaml');
    const before = snapshot();
    expect(await finalize()).toMatchObject({ status: 409, json: { error: expect.stringContaining('infra/deploy.yaml') } });
    expect(snapshot()).toEqual(before);
  });

  it('keeps the plan provisional when only the plan home commit fails', async () => {
    const lock = join(git(planHome, 'rev-parse', '--absolute-git-dir'), 'index.lock');
    writeFileSync(lock, '');
    expect(await finalize()).toMatchObject({ status: 500, json: { error: expect.stringContaining('uncommitted') } });
    expect(await inlinePlanPending(ws)).toBe(true);
    rmSync(lock);
    expect((await finalize()).status).toBe(200);
  });

  it('commits the spec in the plan home', async () => {
    expect((await finalize()).status).toBe(200);
    expect(existsSync(join(planHome, '.pan', 'specs'))).toBe(true);
    expect(await resolvePlanReference(planHome, issue, 'main')).toMatchObject({ kind: 'trailer' });
  });
});
