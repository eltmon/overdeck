import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';

const internalTokenMocks = vi.hoisted(() => ({
  getInternalToken: vi.fn(() => 'test-internal-token'),
}));

vi.mock('../../../../lib/internal-token.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../lib/internal-token.js')>(),
  getInternalToken: internalTokenMocks.getInternalToken,
}));

import { INTERNAL_TOKEN_HEADER } from '../../../../lib/internal-token.js';
import {
  beginCompletePlanningLease,
  commitCompletePlanningWorkspaceGit,
  completePlanningArtifacts,
  completePlanningAutoSpawn,
  completePlanningAutoSpawnAndKill,
  completePlanningWorkspaceGitAddCommands,
  recordPlanningAutoHandoffDeferred,
  recordPlanningAutoHandoffFailure,
  resolveCompletePlanningTerminalStatus,
} from '../../../../lib/overdeck/planning-promotion.js';
import { readPipelineJournal } from '../../../../lib/cloister/pipeline-journal.js';
import { journalHandoffFailed } from '../../../../lib/overdeck/planning-handoff-journal.js';
import { deriveWorkStart } from '../../../../lib/overdeck/work-start-state.js';
import { applyCritiqueGateForPromotion } from '../../../../lib/planning/plan-critique-io.js';
import { planDigest } from '../../../../lib/xbrief/plan-digest.js';
import { readAutoSpawnOnFinalizeFlagAsync, writeAutoSpawnOnFinalizeFlag } from '../../../../lib/planning/spawn-planning-session.js';
import { PlanQualityLintError } from '../../../../lib/xbrief/quality-lint.js';
import { planFinalizedHash } from '../../../../lib/xbrief/plan-finalized.js';
import type { XBriefDocument } from '../../../../lib/xbrief/types.js';
import type { AgentState } from '../../../../lib/agents/agent-state-read.js';

// PAN-3917 W6: the record plane is deleted by W3; these route trees still reach
// it transitively (config-yaml → tier-table → record, workspaces/resolver →
// overdeck/infra → record). Stub the chain entry so the route under test loads.

let projectRoot: string | null = null;
let overdeckHome: string;
let previousOverdeckHome: string | undefined;

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

function makeProject(issueId: string): { projectPath: string; workspacePath: string } {
  projectRoot = mkdtempSync(join(tmpdir(), 'complete-planning-'));
  const workspacePath = join(projectRoot, 'workspaces', `feature-${issueId.toLowerCase()}`);
  return { projectPath: projectRoot, workspacePath };
}

function makeDoc(issueId: string): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.5', created: '2026-05-16T00:00:00.000Z' },
    plan: {
      id: issueId,
      title: 'First run promotion',
      status: 'draft',
      metadata: {
        canonicalFilename: '../../outside.xbrief.json',
        docsJustification: 'Promotion-mechanics fixture; documentation coverage is exercised in the quality-lint suite',
      } as Record<string, unknown>,
      items: [
        {
          id: 'item-1',
          title: 'Promote spec',
          status: 'pending',
          narrative: { Action: 'Promote the finalized spec into the project planning directory' },
          metadata: {
            requiresInspection: false,
            files_scope: ['.pan/spec.vbrief.json'],
            files_scope_confidence: 'high',
            readiness: 'ready',
          },
          subItems: [
            {
              id: 'item-1.ac1',
              title: 'The project spec directory stores the promoted xBRIEF',
              status: 'pending',
              metadata: { kind: 'acceptance_criterion' },
            },
            {
              id: 'item-1.ac2',
              title: 'The promoted xBRIEF persists proposed status',
              status: 'pending',
              metadata: { kind: 'acceptance_criterion' },
            },
          ],
        },
        {
          id: 'item-2',
          title: 'Create tasks',
          status: 'pending',
          narrative: { Action: 'Materialize one task task for each finalized plan item' },
          metadata: {
            requiresInspection: false,
            files_scope: ['.tasks/issues.jsonl'],
            files_scope_confidence: 'high',
            readiness: 'ready',
          },
          subItems: [
            {
              id: 'item-2.ac1',
              title: 'The task materializer creates one task per item',
              status: 'pending',
              metadata: { kind: 'acceptance_criterion' },
            },
            {
              id: 'item-2.ac2',
              title: 'Materialization errors blocks the planning promotion',
              status: 'pending',
              metadata: { kind: 'acceptance_criterion' },
            },
          ],
        },
      ],
      edges: [],
    },
  };
}

function makeRefinalizationDoc(issueId: string, verifyCommand: string): XBriefDocument {
  const doc = makeDoc(issueId);
  doc.plan.title = 'Extract specialist spawn seam';
  doc.plan.items = [
    {
      id: 'wi-1-spawn',
      title: 'Extract specialist spawn seam',
      status: 'pending',
      narrative: {
        Action: 'Extract specialist spawn helpers from the monolith into a focused source module',
      },
      metadata: {
        requiresInspection: false,
        files_scope: [
          'src/lib/cloister/specialists.ts',
          'src/lib/cloister/specialists-spawn.ts',
        ],
        files_scope_confidence: 'high',
        readiness: 'sequential',
        verify_commands: [verifyCommand],
      },
      subItems: [
        {
          id: 'wi-1-spawn.ac1',
          title: `${verifyCommand} passes from the committed extraction tree`,
          status: 'pending',
          metadata: { kind: 'acceptance_criterion' },
        },
        {
          id: 'wi-1-spawn.ac2',
          title: 'The extracted module preserves specialist spawn behavior',
          status: 'pending',
          metadata: { kind: 'acceptance_criterion' },
        },
      ],
    },
  ];
  doc.plan.edges = [];
  return doc;
}

beforeEach(() => {
  previousOverdeckHome = process.env['OVERDECK_HOME'];
  overdeckHome = mkdtempSync(join(tmpdir(), 'complete-planning-home-'));
  process.env['OVERDECK_HOME'] = overdeckHome;
});


afterEach(() => {
  if (projectRoot) {
    rmSync(projectRoot, { recursive: true, force: true });
    projectRoot = null;
  }
  rmSync(overdeckHome, { recursive: true, force: true });
  if (previousOverdeckHome === undefined) delete process.env['OVERDECK_HOME'];
  else process.env['OVERDECK_HOME'] = previousOverdeckHome;
});

describe('commitCompletePlanningWorkspaceGit', () => {
  it('never git-inits a pre-worktree metadata-only directory', async () => {
    const { workspacePath } = makeProject('PAN-3901');
    mkdirSync(join(workspacePath, '.pan'), { recursive: true });
    writeFileSync(join(workspacePath, '.pan', 'spec.vbrief.json'), '{}\n');

    const calls: string[][] = [];
    const execSpy = vi.fn(async (_cmd: string, args: string[]) => {
      calls.push(args);
      return { stdout: '', stderr: '' };
    });

    const result = await commitCompletePlanningWorkspaceGit(workspacePath, 'PAN-3901', null, execSpy as never);

    expect(result).toEqual({ taskWarning: null });
    expect(calls.some((args) => args.length === 1 && args[0] === 'init')).toBe(false);
    expect(calls).toEqual([]);
    expect(existsSync(join(workspacePath, '.git'))).toBe(false);
  });

  it('git-inits and commits a populated workspace directory (PAN-2386 shape)', async () => {
    const { workspacePath } = makeProject('PAN-3902');
    mkdirSync(join(workspacePath, 'src'), { recursive: true });
    writeFileSync(join(workspacePath, '.gitignore'), '.overdeck/\n');
    writeFileSync(join(workspacePath, 'src', 'index.ts'), 'export {};\n');

    const calls: string[][] = [];
    const execSpy = vi.fn(async (_cmd: string, args: string[]) => {
      calls.push(args);
      if (args[0] === 'diff') throw new Error('staged changes present');
      return { stdout: '', stderr: '' };
    });

    const result = await commitCompletePlanningWorkspaceGit(workspacePath, 'PAN-3902', null, execSpy as never);

    expect(result).toEqual({ taskWarning: null });
    expect(calls).toEqual([
      ['init'],
      ['add', '.gitignore'],
      ['diff', '--cached', '--quiet'],
      ['commit', '-m', 'chore(plan): complete planning for PAN-3902', '--no-verify'],
    ]);
    expect(calls.some((args) => args[0] === 'push')).toBe(false);
  });

  // PAN-1728: the finalize commit carries the Plan-Finalized trailer in the repo that holds the spec.
  function makeGitWorkspace(issueId: string, specDir: string): { workspacePath: string; specPath: string; hash: string } {
    const { workspacePath } = makeProject(issueId);
    mkdirSync(join(workspacePath, '.git'), { recursive: true });
    mkdirSync(join(workspacePath, 'src'), { recursive: true });
    writeFileSync(join(workspacePath, 'src', 'index.ts'), 'export {};\n');
    const specPath = join(workspacePath, specDir, '.pan', 'specs', `2026-09-29-${issueId}-plan.xbrief.json`);
    mkdirSync(join(specPath, '..'), { recursive: true });
    const bytes = '{\n  "plan": { "id": "finalized" }\n}\n';
    writeFileSync(specPath, bytes);
    return { workspacePath, specPath, hash: planFinalizedHash(bytes) };
  }

  function gitSpy(specRepo: string) {
    const calls: Array<{ args: string[]; cwd: string }> = [];
    const execSpy = vi.fn(async (_cmd: string, args: string[], options: { cwd: string }) => {
      calls.push({ args, cwd: options.cwd });
      if (args[0] === 'diff') throw new Error('staged changes present');
      if (args[0] === 'rev-parse') return { stdout: `${specRepo}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });
    return { calls, execSpy };
  }

  it('writes the Plan-Finalized trailer on the finalize commit when the spec is in gitRoot', async () => {
    const { workspacePath, specPath, hash } = makeGitWorkspace('PAN-1801', '');
    const { calls, execSpy } = gitSpy(workspacePath);

    await commitCompletePlanningWorkspaceGit(workspacePath, 'PAN-1801', null, execSpy as never, specPath);

    const commits = calls.filter((call) => call.args[0] === 'commit');
    expect(commits).toEqual([{
      args: ['commit', '-m', 'chore(plan): complete planning for PAN-1801', '-m', `Plan-Finalized: ${hash}`, '--no-verify'],
      cwd: workspacePath,
    }]);
  });

  it('commits the polyrepo spec in its own repo with the trailer and leaves the wrapper commit bare', async () => {
    const { workspacePath, specPath, hash } = makeGitWorkspace('PAN-1802', 'infra');
    const specRepo = join(workspacePath, 'infra');
    const { calls, execSpy } = gitSpy(specRepo);

    await commitCompletePlanningWorkspaceGit(workspacePath, 'PAN-1802', null, execSpy as never, specPath);

    expect(calls.filter((call) => call.args[0] === 'commit')).toEqual([
      { args: ['commit', '-m', 'chore(plan): complete planning for PAN-1802', '--no-verify'], cwd: workspacePath },
      { args: ['commit', '-m', 'chore(plan): complete planning for PAN-1802', '-m', `Plan-Finalized: ${hash}`, '--no-verify'], cwd: specRepo },
    ]);
    expect(calls).toContainEqual({ args: ['add', '.pan/'], cwd: specRepo });
  });

  it('keeps today\'s commit arguments when no spec path is given', async () => {
    const { workspacePath } = makeGitWorkspace('PAN-1803', '');
    const { calls, execSpy } = gitSpy(workspacePath);

    await commitCompletePlanningWorkspaceGit(workspacePath, 'PAN-1803', null, execSpy as never);

    expect(calls.map((call) => call.args)).toEqual([
      ['add', '.pan/'],
      ['diff', '--cached', '--quiet'],
      ['commit', '-m', 'chore(plan): complete planning for PAN-1803', '--no-verify'],
    ]);
    expect(calls.some((call) => call.args[0] === 'push')).toBe(false);
  });
});

describe('completePlanningArtifacts', () => {
  it('serializes concurrent complete-planning attempts for the same issue', async () => {
    const first = beginCompletePlanningLease('PAN-2247');
    const second = beginCompletePlanningLease('pan-2247', true);

    expect(first.started).toBe(true);
    expect(second.started).toBe(false);
    expect(first.autoSpawnRequested()).toBe(true);

    first.release();
    await flush();

    const third = beginCompletePlanningLease('PAN-2247');
    expect(third.started).toBe(true);
    third.release();
    await flush();
  });

  it('stages workspace planning artifacts without force-adding .pan', () => {
    const issueId = 'PAN-1931';
    const { workspacePath } = makeProject(issueId);
    mkdirSync(join(workspacePath, '.pan', 'drafts'), { recursive: true });
    mkdirSync(join(workspacePath, '.pan', 'specs'), { recursive: true });
    writeFileSync(join(workspacePath, '.gitignore'), [
      '.pan/continue.json',
      '.pan/spec.vbrief.json',
      '',
    ].join('\n'));
    writeFileSync(join(workspacePath, '.pan', 'drafts', 'PAN-1931.md'), '# Draft\n');
    writeFileSync(join(workspacePath, '.pan', 'specs', 'PAN-1931.xbrief.json'), '{}\n');
    writeFileSync(join(workspacePath, '.pan', 'continue.json'), '{}\n');
    writeFileSync(join(workspacePath, '.pan', 'spec.vbrief.json'), '{}\n');

    const commands = completePlanningWorkspaceGitAddCommands(workspacePath);
    expect(commands).toEqual([
      ['add', '.pan/'],
      ['add', '.gitignore'],
    ]);
    expect(commands.flat()).not.toContain('-f');
  });


  it('promotes a first-run workspace draft and reports one xBRIEF task per plan item', async () => {
    const issueId = 'PAN-1143';
    const { projectPath, workspacePath } = makeProject(issueId);
    await mkdir(join(workspacePath, '.pan'), { recursive: true });
    writeFileSync(join(workspacePath, '.pan', 'spec.vbrief.json'), JSON.stringify(makeDoc(issueId), null, 2));

    const result = await completePlanningArtifacts({
      projectPath,
      workspacePath,
      issueId,
    });

    // PAN-3917: the promoted spec lands in the ISSUE WORKSPACE's own
    // `.pan/specs`, on the feature branch, not on a shared state branch.
    const specFiles = readdirSync(join(workspacePath, '.pan', 'specs'));
    expect(specFiles).toEqual([result.proposed.filename]);
    expect(result.proposed.filename).toMatch(/^\d{4}-\d{2}-\d{2}-PAN-1143-first-run-promotion\.xbrief\.json$/);
    expect(result.proposed.path).toBe(join(workspacePath, '.pan', 'specs', result.proposed.filename));
    expect(result.taskCount).toBe(2);

    const promoted = JSON.parse(readFileSync(result.proposed.path, 'utf-8'));
    expect(promoted.status).toBe('proposed');
    expect(promoted.plan.status).toBe('proposed');
  });

  it('promotes the authored .pan spec when a stored .overdeck draft also exists', async () => {
    const issueId = 'PAN-3467';
    const { projectPath, workspacePath } = makeProject(issueId);
    await Promise.all([
      mkdir(join(workspacePath, '.overdeck'), { recursive: true }),
      mkdir(join(workspacePath, '.pan'), { recursive: true }),
    ]);
    const storedDraft = makeDoc(issueId);
    storedDraft.plan.title = 'Stored server draft';
    const authoredDoc = makeDoc(issueId);
    authoredDoc.plan.title = 'Operator-authored plan';
    authoredDoc.plan.items[0]!.id = 'operator-authored';
    writeFileSync(join(workspacePath, '.overdeck', 'spec.vbrief.json'), JSON.stringify(storedDraft, null, 2));
    writeFileSync(join(workspacePath, '.pan', 'spec.vbrief.json'), JSON.stringify(authoredDoc, null, 2));

    const result = await completePlanningArtifacts({
      projectPath,
      workspacePath,
      issueId,
    });

    const promoted = JSON.parse(readFileSync(result.proposed.path, 'utf-8')) as XBriefDocument;
    expect(promoted.plan.title).toBe('Operator-authored plan');
    expect(promoted.plan.items[0]?.id).toBe('operator-authored');
  });

  it('rejects quality lint failures before writing a proposed spec', async () => {
    const issueId = 'PAN-1149';
    const { projectPath, workspacePath } = makeProject(issueId);
    await mkdir(join(workspacePath, '.pan'), { recursive: true });
    const badDoc = makeDoc(issueId);
    badDoc.plan.items[0]!.subItems = [
      {
        id: 'task-1.ac1',
        title: 'Feature works as expected',
        status: 'pending',
        metadata: { kind: 'acceptance_criterion' },
      },
      {
        id: 'task-1.ac2',
        title: 'Given valid input then it returns success',
        status: 'pending',
        metadata: { kind: 'acceptance_criterion' },
      },
    ];
    writeFileSync(join(workspacePath, '.pan', 'spec.vbrief.json'), JSON.stringify(badDoc, null, 2));

    await expect(completePlanningArtifacts({
      projectPath,
      workspacePath,
      issueId,
    })).rejects.toMatchObject({
      name: 'PlanQualityLintError',
      issues: expect.arrayContaining([
        expect.objectContaining({ rule: 'ac-banned-phrase' }),
      ]),
    } satisfies Partial<PlanQualityLintError>);

    expect(existsSync(join(projectPath, '.pan', 'specs')) ? readdirSync(join(projectPath, '.pan', 'specs')) : []).toEqual([]);
  });

  // PAN-3917: item progress was a status-override map on the issue record.
  // There is no record and no overlay — re-finalization rewrites the one spec
  // in place, which is what this asserts.
  it('re-finalizes an active plan in place', async () => {
    const issueId = 'PAN-2232';
    const { projectPath, workspacePath } = makeProject(issueId);
    const specsDir = join(workspacePath, '.pan', 'specs');
    const workspacePanDir = join(workspacePath, '.pan');
    await Promise.all([
      mkdir(specsDir, { recursive: true }),
      mkdir(workspacePanDir, { recursive: true }),
    ]);

    const canonicalFilename = '2026-07-16-PAN-2232-extract-specialist-spawn-seam.xbrief.json';
    const canonicalPath = join(specsDir, canonicalFilename);
    const activeDoc = makeRefinalizationDoc(issueId, 'npm run lint');
    writeFileSync(canonicalPath, JSON.stringify({
      ...activeDoc,
      status: 'active',
      plan: { ...activeDoc.plan, status: 'active' },
    }, null, 2));

    const updatedDoc = makeRefinalizationDoc(issueId, 'npm run typecheck');
    writeFileSync(
      join(workspacePanDir, 'spec.vbrief.json'),
      JSON.stringify(updatedDoc, null, 2),
    );

    const result = await completePlanningArtifacts({
      projectPath,
      workspacePath,
      issueId,
    });

    expect(result.proposed).toEqual({ path: canonicalPath, filename: canonicalFilename });
    expect(readdirSync(specsDir)).toEqual([canonicalFilename]);
    const promoted = JSON.parse(readFileSync(canonicalPath, 'utf-8')) as XBriefDocument & { status: string };
    expect(promoted.status).toBe('proposed');
    expect(promoted.plan.items[0]?.metadata?.verify_commands).toEqual(['npm run typecheck']);
  });

  it('does not auto-spawn when autoSpawn is omitted', async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new Error('fetch should not be called');
    };

    await expect(completePlanningAutoSpawn({
      issueId: 'PAN-1146',
      dashboardOrigin: 'http://127.0.0.1:3011',
      fetchImpl,
    })).resolves.toBeNull();
  });

  it('auto-spawns a work agent through the launch-owned consent boundary', async () => {
    const fetchImpl: typeof fetch = async (input, init) => {
      expect(String(input)).toBe('http://127.0.0.1:3011/api/agents');
      expect(init?.method).toBe('POST');
      expect(init?.headers).toMatchObject({
        origin: 'http://127.0.0.1:3011',
        [INTERNAL_TOKEN_HEADER]: 'test-internal-token',
      });
      expect(JSON.parse(String(init?.body))).toEqual({
        issueId: 'PAN-1146',
        role: 'work',
        startedBy: 'planning-auto-handoff',
        autoSpawnConsentRequired: true,
        // PAN-3977: an unattended start acknowledges tight RAM and a high
        // agent count only, never the ceiling or leaked specialists.
        guardrailAcknowledgedWarnings: ['memory_tight', 'agent_count_high'],
      });
      return new Response(JSON.stringify({ success: true, agentId: 'agent-pan-1146' }), { status: 200 });
    };

    await expect(completePlanningAutoSpawn({
      issueId: 'PAN-1146',
      autoSpawn: true,
      dashboardOrigin: 'http://127.0.0.1:3011',
      fetchImpl,
    })).resolves.toEqual({
      workAgentSpawned: true,
      workAgentSession: 'agent-pan-1146',
      workAgentRequestedAt: expect.any(String),
    });
  });

  // PAN-3634: the auto-handoff copies Flywheel provenance only when the
  // planning session it hands off from was itself Flywheel-started.
  it('sends planning-auto-handoff when the planning session was operator-started', async () => {
    const fetchImpl: typeof fetch = async (_input, init) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        startedBy: 'planning-auto-handoff',
        autoSpawnConsentRequired: true,
      });
      return new Response(JSON.stringify({ success: true, agentId: 'agent-pan-3634a' }), { status: 200 });
    };

    await expect(completePlanningAutoSpawn({
      issueId: 'PAN-3634a',
      autoSpawn: true,
      dashboardOrigin: 'http://127.0.0.1:3011',
      fetchImpl,
      readAgentState: () => ({ startedBy: 'operator:cli:pan-start' }) as AgentState,
    })).resolves.toEqual({
      workAgentSpawned: true,
      workAgentSession: 'agent-pan-3634a',
      workAgentRequestedAt: expect.any(String),
    });
  });

  it('sends planning-auto-handoff when no planning session state exists', async () => {
    const fetchImpl: typeof fetch = async (_input, init) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        startedBy: 'planning-auto-handoff',
      });
      return new Response(JSON.stringify({ success: true, agentId: 'agent-pan-3634b' }), { status: 200 });
    };

    await expect(completePlanningAutoSpawn({
      issueId: 'PAN-3634b',
      autoSpawn: true,
      dashboardOrigin: 'http://127.0.0.1:3011',
      fetchImpl,
      readAgentState: () => null,
    })).resolves.toEqual({
      workAgentSpawned: true,
      workAgentSession: 'agent-pan-3634b',
      workAgentRequestedAt: expect.any(String),
    });
  });

  it('carries flywheel:conv-flywheel when the planning session was Flywheel-started', async () => {
    const fetchImpl: typeof fetch = async (_input, init) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        startedBy: 'flywheel:conv-flywheel',
        autoSpawnConsentRequired: true,
      });
      return new Response(JSON.stringify({ success: true, agentId: 'agent-pan-3634c' }), { status: 200 });
    };

    await expect(completePlanningAutoSpawn({
      issueId: 'PAN-3634c',
      autoSpawn: true,
      dashboardOrigin: 'http://127.0.0.1:3011',
      fetchImpl,
      readAgentState: () => ({ startedBy: 'flywheel:conv-flywheel' }) as AgentState,
    })).resolves.toEqual({
      workAgentSpawned: true,
      workAgentSession: 'agent-pan-3634c',
      workAgentRequestedAt: expect.any(String),
    });
  });

  // PAN-3977: the acknowledgement covers advisory warnings only. A hard
  // guardrail block still refuses the spawn. PAN-4155: that refusal is a
  // deferral deacon-lite retries, not a failure.
  it('reports a hard guardrail block as a deferred handoff', async () => {
    const result = await completePlanningAutoSpawn({
      issueId: 'PAN-3977',
      autoSpawn: true,
      dashboardOrigin: 'http://127.0.0.1:3011',
      fetchImpl: async () => new Response(JSON.stringify({
        success: false,
        blocked: true,
        skipped: true,
        error: 'Available RAM is critically low (1.2 GB).',
        guardrails: { blocked: true, requiresAcknowledgement: false, status: 503 },
      }), { status: 503 }),
    });

    expect(result).toEqual({
      workAgentSpawned: false,
      workAgentError: 'Available RAM is critically low (1.2 GB).',
      workAgentSkipReason: 'guardrails',
      workAgentHttpStatus: 503,
      workAgentDeferred: true,
    });
    expect(resolveCompletePlanningTerminalStatus(true, result)).toBe('failure');
  });

  // PAN-4155: only a response carrying a guardrail decision is deferred. The
  // start gate and the dirty-tree guard also answer 409, and waiting does not
  // fix either, so they stay failures.
  it('does not defer a 409 that carries no guardrail decision', async () => {
    const result = await completePlanningAutoSpawn({
      issueId: 'PAN-4155',
      autoSpawn: true,
      dashboardOrigin: 'http://127.0.0.1:3011',
      fetchImpl: async () => new Response(JSON.stringify({
        success: false,
        error: 'Workspace has uncommitted changes',
      }), { status: 409 }),
    });

    expect(result).toEqual({
      workAgentSpawned: false,
      workAgentError: 'Workspace has uncommitted changes',
      workAgentSkipReason: 'guardrails',
      workAgentHttpStatus: 409,
    });
  });

  it('journals a guardrail-deferred handoff for deacon-lite and records no planning failure', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'pan-4155-deferred-'));
    try {
      const emitActivity = vi.fn();
      const result = recordPlanningAutoHandoffDeferred({
        issueId: 'PAN-4155',
        workspacePath: workspace,
        result: {
          workAgentSpawned: false,
          workAgentSkipReason: 'guardrails',
          workAgentError: 'Agent ceiling reached',
          workAgentHttpStatus: 429,
          workAgentDeferred: true,
        },
        emitActivity,
        readDeaconPaused: () => false,
      });

      expect(result).toEqual({ error: 'Agent ceiling reached', deaconPaused: false });
      const entries = readPipelineJournal(workspace);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        type: 'handoff.deferred',
        issueId: 'PAN-4155',
        source: 'complete-planning',
        data: { attempt: 0, reason: 'guardrails', error: 'Agent ceiling reached', httpStatus: 429 },
      });
      expect(entries[0]!.data).not.toHaveProperty('deaconPaused');
      const data = entries[0]!.data as { deferredAt: string; nextRetryAt: string };
      expect(Date.parse(data.nextRetryAt) - Date.parse(data.deferredAt)).toBe(2 * 60_000);
      expect(emitActivity).toHaveBeenCalledWith(expect.objectContaining({
        source: 'plan',
        level: 'warn',
        issueId: 'PAN-4155',
        message: expect.stringContaining('deferred by spawn guardrails'),
      }));
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('journals a frozen-Deacon hold and says the retry is held', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'pan-4210-frozen-'));
    try {
      const emitActivity = vi.fn();
      const result = recordPlanningAutoHandoffDeferred({
        issueId: 'PAN-4155',
        workspacePath: workspace,
        result: {
          workAgentSpawned: false,
          workAgentSkipReason: 'guardrails',
          workAgentError: 'Agent ceiling reached',
          workAgentHttpStatus: 429,
          workAgentDeferred: true,
        },
        emitActivity,
        readDeaconPaused: () => true,
      });

      expect(result).toEqual({ error: 'Agent ceiling reached', deaconPaused: true });
      const entries = readPipelineJournal(workspace);
      expect(entries[0]).toMatchObject({ data: { deaconPaused: true } });
      expect(emitActivity).toHaveBeenCalledWith(expect.objectContaining({
        source: 'plan',
        level: 'warn',
        issueId: 'PAN-4155',
        message: expect.stringMatching(/held while the Deacon is frozen.*pan start PAN-4155/),
      }));
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  // PAN-4399: a stack-unhealthy deferral journals its own reason and never
  // mentions "guardrails" — the operator sees the real cause.
  it('journals a stack-unhealthy deferred handoff with its own reason', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'pan-4399-stack-unhealthy-'));
    try {
      const emitActivity = vi.fn();
      const result = recordPlanningAutoHandoffDeferred({
        issueId: 'PAN-4399',
        workspacePath: workspace,
        result: {
          workAgentSpawned: false,
          workAgentSkipReason: 'stack-unhealthy',
          workAgentError: 'Workspace docker stack for PAN-4399 is not healthy: no containers found',
          workAgentHttpStatus: 422,
          workAgentDeferred: true,
        },
        emitActivity,
        readDeaconPaused: () => false,
      });

      expect(result).toEqual({ error: 'Workspace docker stack for PAN-4399 is not healthy: no containers found', deaconPaused: false });
      const entries = readPipelineJournal(workspace);
      expect(entries[0]).toMatchObject({
        type: 'handoff.deferred',
        issueId: 'PAN-4399',
        source: 'complete-planning',
        data: { reason: 'stack-unhealthy' },
      });
      expect(emitActivity).toHaveBeenCalledWith(expect.objectContaining({
        source: 'plan',
        level: 'warn',
        issueId: 'PAN-4399',
        message: expect.stringContaining('the workspace docker stack is unhealthy'),
      }));
      expect(emitActivity.mock.calls[0]![0].message).not.toMatch(/guardrails/);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('reports queued container startup without claiming launch acceptance', async () => {
    await expect(completePlanningAutoSpawn({
      issueId: 'PAN-1146',
      autoSpawn: true,
      dashboardOrigin: 'http://127.0.0.1:3011',
      fetchImpl: async () => new Response(JSON.stringify({
        success: true,
        startingContainers: true,
        agentId: 'agent-pan-1146',
      }), { status: 200 }),
    })).resolves.toEqual({
      workAgentSpawned: true,
      workAgentQueued: true,
      workAgentSession: 'agent-pan-1146',
      workAgentRequestedAt: expect.any(String),
    });
  });

  it('retains current-cycle consent when auto-spawn fails', async () => {
    await writeAutoSpawnOnFinalizeFlag('PAN-1146', true);
    const result = await completePlanningAutoSpawn({
      issueId: 'PAN-1146',
      autoSpawn: true,
      dashboardOrigin: 'http://127.0.0.1:3011',
      fetchImpl: async (_input, init) => {
        expect(init?.headers).toMatchObject({ [INTERNAL_TOKEN_HEADER]: 'test-internal-token' });
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      },
    });

    expect(result).toEqual({
      workAgentSpawned: false,
      workAgentError: 'unauthorized',
      workAgentSkipReason: 'unauthorized',
      workAgentHttpStatus: 401,
    });
    expect(resolveCompletePlanningTerminalStatus(true, result)).toBe('failure');
    await expect(readAutoSpawnOnFinalizeFlagAsync('PAN-1146')).resolves.toBe(true);
  });

  // PAN-3917: there is no stored pipeline state to mark stuck — the failure is
  // the event plus the operator-visible activity line.
  it('records a refused auto-handoff as a planning failure event', async () => {
    const append = vi.fn(() => Effect.succeed(undefined));
    const emitActivity = vi.fn();

    await expect(recordPlanningAutoHandoffFailure({
      issueId: 'PAN-2860',
      result: {
        workAgentSpawned: false,
        workAgentSkipReason: 'guardrails',
        workAgentError: 'Workspace has uncommitted changes',
      },
      eventStore: { append },
      now: () => '2026-07-17T00:00:00.000Z',
      emitActivity,
    })).resolves.toBe('Workspace has uncommitted changes');

    expect(append).toHaveBeenCalledWith({
      type: 'planning.failed',
      timestamp: '2026-07-17T00:00:00.000Z',
      payload: {
        issueId: 'PAN-2860',
        error: 'Workspace has uncommitted changes',
        stage: 'auto-handoff',
        workAgentSkipReason: 'guardrails',
        workAgentError: 'Workspace has uncommitted changes',
      },
    });
    expect(emitActivity).toHaveBeenCalledWith(expect.objectContaining({
      source: 'plan',
      level: 'error',
      issueId: 'PAN-2860',
      message: expect.stringContaining('work-agent startup failed'),
    }));
  });

  // PAN-4399: a stack-unhealthy refusal is deferred to deacon-lite's retry,
  // same as a guardrail refusal — completePlanningAutoSpawn no longer chains
  // a rebuild-and-start request of its own.
  it('defers a stack-unhealthy refusal instead of chaining rebuild-and-start', async () => {
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push(String(input));
      expect(init?.headers).toMatchObject({ [INTERNAL_TOKEN_HEADER]: 'test-internal-token' });
      return new Response(JSON.stringify({
        success: false,
        blocked: true,
        skipped: true,
        error: 'Workspace docker stack for PAN-1147 is not healthy: no containers found',
        stackHealth: { healthy: false, reasons: ['no containers found'] },
      }), { status: 422 });
    };

    await expect(completePlanningAutoSpawn({
      issueId: 'PAN-1147',
      autoSpawn: true,
      dashboardOrigin: 'http://127.0.0.1:3011',
      fetchImpl,
    })).resolves.toEqual({
      workAgentSpawned: false,
      workAgentError: 'Workspace docker stack for PAN-1147 is not healthy: no containers found',
      workAgentSkipReason: 'stack-unhealthy',
      workAgentHttpStatus: 422,
      workAgentDeferred: true,
    });
    expect(requests).toEqual(['http://127.0.0.1:3011/api/agents']);
  });

  it('kills the planning session immediately after autoSpawn succeeds', async () => {
    const events: string[] = [];
    const fetchImpl: typeof fetch = async () => {
      events.push('spawn');
      return new Response(JSON.stringify({ success: true, agentId: 'agent-pan-1148' }), { status: 200 });
    };

    await expect(completePlanningAutoSpawnAndKill({
      issueId: 'PAN-1148',
      autoSpawn: true,
      skipKill: false,
      sessionName: 'planning-pan-1148',
      dashboardOrigin: 'http://127.0.0.1:3011',
      fetchImpl,
      killSessionImpl: async (sessionName) => { events.push(`kill:${sessionName}`); },
      scheduleKill: () => { throw new Error('kill should not be delayed'); },
    })).resolves.toEqual({
      workAgentSpawned: true,
      workAgentSession: 'agent-pan-1148',
      workAgentRequestedAt: expect.any(String),
    });
    expect(events).toEqual(['spawn', 'kill:planning-pan-1148']);
  });

  it('kills the planning session immediately after autoSpawn fails', async () => {
    const events: string[] = [];
    const fetchImpl: typeof fetch = async () => {
      events.push('spawn');
      throw new Error('network unavailable');
    };

    await expect(completePlanningAutoSpawnAndKill({
      issueId: 'PAN-1149',
      autoSpawn: true,
      skipKill: false,
      sessionName: 'planning-pan-1149',
      dashboardOrigin: 'http://127.0.0.1:3011',
      fetchImpl,
      killSessionImpl: async (sessionName) => { events.push(`kill:${sessionName}`); },
      scheduleKill: () => { throw new Error('kill should not be delayed'); },
    })).resolves.toEqual({
      workAgentSpawned: false,
      workAgentError: 'network unavailable',
      workAgentSkipReason: 'spawn-failed',
    });
    expect(events).toEqual(['spawn', 'kill:planning-pan-1149']);
  });

  // PAN-6320: the start gate's 409 carries its lifecycle snapshot. A refusal
  // that names a live pane is retried 20 s later, before the planner closes.
  const startGateRefusal = (hasLivePane: boolean) => new Response(JSON.stringify({
    error: 'Agent agent-pan-6320 cannot start fresh: its pane is still live (no agent record).',
    lifecycle: { agentId: 'agent-pan-6320', hasLivePane, canStartFresh: false },
  }), { status: 409 });

  describe('start-gate refusal retry (PAN-6320)', () => {
    // Only setTimeout is faked: the retry writes lifecycle.log (real file I/O)
    // before it schedules the wait, so the test lets setImmediate turns pass
    // until the wait is scheduled, then advances it.
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
    afterEach(() => { vi.useRealTimers(); });
    const untilRetryScheduled = async () => {
      for (let turn = 0; turn < 10_000 && vi.getTimerCount() === 0; turn += 1) {
        await new Promise<void>((resolve) => { setImmediate(resolve); });
      }
      expect(vi.getTimerCount()).toBe(1);
    };

    it('retries a live-pane refusal 20 s later and starts the work agent', async () => {
      const events: string[] = [];
      const responses = [startGateRefusal(true), new Response(JSON.stringify({ success: true, agentId: 'agent-pan-6320' }), { status: 200 })];
      const fetchImpl: typeof fetch = async () => {
        events.push('spawn');
        return responses.shift()!;
      };

      const pending = completePlanningAutoSpawnAndKill({
        issueId: 'PAN-6320',
        autoSpawn: true,
        skipKill: false,
        sessionName: 'planning-pan-6320',
        dashboardOrigin: 'http://127.0.0.1:3011',
        fetchImpl,
        killSessionImpl: async (sessionName) => { events.push(`kill:${sessionName}`); },
      });
      await untilRetryScheduled();
      await vi.advanceTimersByTimeAsync(19_999);
      expect(events).toEqual(['spawn']);
      await vi.advanceTimersByTimeAsync(1);

      await expect(pending).resolves.toEqual({
        workAgentSpawned: true,
        workAgentSession: 'agent-pan-6320',
        workAgentRequestedAt: expect.any(String),
      });
      expect(events).toEqual(['spawn', 'spawn', 'kill:planning-pan-6320']);
      const lifecycleLog = readFileSync(join(overdeckHome, 'agents', 'agent-pan-6320', 'lifecycle.log'), 'utf8');
      expect(lifecycleLog).toContain('"event":"agent.start_retry_scheduled"');
      expect(lifecycleLog).toContain('"event":"agent.start_retry_succeeded"');
    });

    it('gives up after three refused attempts and reports the attempt count', async () => {
      const events: string[] = [];
      const fetchImpl: typeof fetch = async () => {
        events.push('spawn');
        return startGateRefusal(true);
      };

      const pending = completePlanningAutoSpawnAndKill({
        issueId: 'PAN-6320',
        autoSpawn: true,
        skipKill: false,
        sessionName: 'planning-pan-6320',
        dashboardOrigin: 'http://127.0.0.1:3011',
        fetchImpl,
        killSessionImpl: async (sessionName) => { events.push(`kill:${sessionName}`); },
      });
      for (let retry = 0; retry < 2; retry += 1) {
        await untilRetryScheduled();
        await vi.advanceTimersByTimeAsync(20_000);
      }

      await expect(pending).resolves.toMatchObject({
        workAgentSpawned: false,
        workAgentSkipReason: 'start-blocked',
        workAgentHttpStatus: 409,
        workAgentBlockedByLivePane: true,
        workAgentAttempts: 3,
      });
      expect(events).toEqual(['spawn', 'spawn', 'spawn', 'kill:planning-pan-6320']);
      const lifecycleLog = readFileSync(join(overdeckHome, 'agents', 'agent-pan-6320', 'lifecycle.log'), 'utf8');
      expect(lifecycleLog).toContain('"event":"agent.start_retry_exhausted"');
    });

    it('does not retry a start-gate refusal without a live pane (a saved session waiting does not clear)', async () => {
      const events: string[] = [];
      const fetchImpl: typeof fetch = async () => {
        events.push('spawn');
        return startGateRefusal(false);
      };

      const result = await completePlanningAutoSpawnAndKill({
        issueId: 'PAN-6320',
        autoSpawn: true,
        skipKill: true,
        sessionName: 'planning-pan-6320',
        dashboardOrigin: 'http://127.0.0.1:3011',
        fetchImpl,
      });

      expect(result).toMatchObject({ workAgentSpawned: false, workAgentSkipReason: 'start-blocked' });
      expect(result).not.toHaveProperty('workAgentAttempts');
      expect(events).toEqual(['spawn']);
    });
  });

  it('journals a retry give-up as handoff.abandoned outcome=gave-up so the work-start read shows a stall', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'pan-6320-gave-up-'));
    try {
      journalHandoffFailed(workspace, 'PAN-6320', {
        workAgentSpawned: false,
        workAgentSkipReason: 'start-blocked',
        workAgentError: 'Agent agent-pan-6320 cannot start fresh: its pane is still live (no agent record).',
        workAgentAttempts: 3,
      });
      const [entry] = readPipelineJournal(workspace);
      expect(entry).toMatchObject({
        type: 'handoff.abandoned',
        data: { outcome: 'gave-up', attempt: 3, skipReason: 'start-blocked' },
      });
      expect(deriveWorkStart({ lastHandoff: entry!, workAgentStartedAt: null }, Date.now())).toMatchObject({ status: 'not-started' });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('preserves the delayed kill when autoSpawn is false', async () => {
    const events: string[] = [];
    await expect(completePlanningAutoSpawnAndKill({
      issueId: 'PAN-1150',
      autoSpawn: false,
      skipKill: false,
      sessionName: 'planning-pan-1150',
      dashboardOrigin: 'http://127.0.0.1:3011',
      fetchImpl: async () => { throw new Error('fetch should not be called'); },
      killSessionImpl: async (sessionName) => { events.push(`kill:${sessionName}`); },
      scheduleKill: (_callback, delayMs) => { events.push(`schedule:${delayMs}`); },
    })).resolves.toBeNull();
    expect(events).toEqual(['schedule:1500']);
  });

  it('does not kill the planning session when skipKill is true', async () => {
    const events: string[] = [];
    await expect(completePlanningAutoSpawnAndKill({
      issueId: 'PAN-1151',
      autoSpawn: true,
      skipKill: true,
      sessionName: 'planning-pan-1151',
      dashboardOrigin: 'http://127.0.0.1:3011',
      fetchImpl: async () => new Response(JSON.stringify({ success: true, agentId: 'agent-pan-1151' }), { status: 200 }),
      killSessionImpl: async (sessionName) => { events.push(`kill:${sessionName}`); },
      scheduleKill: () => { throw new Error('kill should not be scheduled'); },
    })).resolves.toEqual({
      workAgentSpawned: true,
      workAgentSession: 'agent-pan-1151',
      workAgentRequestedAt: expect.any(String),
    });
    expect(events).toEqual([]);
  });
});

describe('plan critique gate', () => {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Overdeck Test',
    GIT_AUTHOR_EMAIL: 'test@overdeck.local',
    GIT_COMMITTER_NAME: 'Overdeck Test',
    GIT_COMMITTER_EMAIL: 'test@overdeck.local',
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: gitEnv, stdio: 'ignore' });

  function critiqueWorkspace(issueId: string, prd = '# PRD\n') {
    const { workspacePath } = makeProject(issueId);
    const drafts = join(workspacePath, '.pan', 'drafts');
    mkdirSync(drafts, { recursive: true });
    git(workspacePath, 'init', '-b', 'main');
    const prdPath = join(drafts, `${issueId}.md`);
    writeFileSync(prdPath, prd);
    git(workspacePath, 'add', '.');
    git(workspacePath, 'commit', '-m', 'prd');
    return { workspacePath, prdPath, drafts };
  }

  const flagged = async () => ['architecture'];

  it('refuses a flagged plan with no critique', async () => {
    const { workspacePath } = critiqueWorkspace('PAN-4341');
    const gate = await applyCritiqueGateForPromotion({
      issueId: 'PAN-4341', workspacePath, doc: makeDoc('PAN-4341'), forced: false, getLabels: flagged, warn: vi.fn(),
    });
    expect(gate.ok).toBe(false);
    expect(gate.result.kind).toBe('missing');
  });

  it('passes when the critique matches and the PRD answers every blocking finding', async () => {
    const doc = makeDoc('PAN-4341');
    const { workspacePath, drafts } = critiqueWorkspace('PAN-4341', '# PRD\n\n## Critique response\n\n### Missing rollback\n\nAdded WI-9.\n');
    writeFileSync(join(drafts, 'PAN-4341-critique.md'), `plan-digest: ${planDigest(doc)}\n\n## blocks-the-design: Missing rollback\n## footnote: Typo\n`);
    const gate = await applyCritiqueGateForPromotion({
      issueId: 'PAN-4341', workspacePath, doc, forced: false, getLabels: flagged, warn: vi.fn(),
    });
    expect(gate).toMatchObject({ ok: true, result: { kind: 'answered' } });
  });

  it('refuses a critique written for an earlier draft as stale', async () => {
    const doc = makeDoc('PAN-4341');
    const { workspacePath, drafts } = critiqueWorkspace('PAN-4341');
    writeFileSync(join(drafts, 'PAN-4341-critique.md'), `plan-digest: ${planDigest(doc)}\n\n## footnote: fine\n`);
    doc.plan.items[0]!.title = 'Promote spec, changed after the critique';
    const gate = await applyCritiqueGateForPromotion({
      issueId: 'PAN-4341', workspacePath, doc, forced: false, getLabels: flagged, warn: vi.fn(),
    });
    expect(gate.ok).toBe(false);
    expect(gate.result.kind).toBe('stale');
  });

  it('proceeds at the two-round cap and lists unresolved findings in the PRD', async () => {
    const { workspacePath, prdPath, drafts } = critiqueWorkspace('PAN-4341');
    writeFileSync(join(drafts, 'PAN-4341-critique.md'), `plan-digest: ${'1'.repeat(64)}\n\n## blocks-the-design: First gap\n`);
    writeFileSync(join(drafts, 'PAN-4341-critique-2.md'), `plan-digest: ${'2'.repeat(64)}\n\n## blocks-the-design: Second gap\n## sharpens-framing: Naming\n`);
    git(workspacePath, 'add', '.');
    git(workspacePath, 'commit', '-m', 'two critique rounds');

    const gate = await applyCritiqueGateForPromotion({
      issueId: 'PAN-4341', workspacePath, doc: makeDoc('PAN-4341'), forced: false, getLabels: flagged, warn: vi.fn(),
    });

    expect(gate).toMatchObject({ ok: true, result: { kind: 'cap-reached', unresolved: ['Second gap'] } });
    const prd = readFileSync(prdPath, 'utf-8');
    expect(prd).toContain('## Critique response');
    expect(prd).toContain('### Unresolved after two critic rounds');
    expect(prd).toContain('- Second gap');
  });

  it('does not require a critique for unflagged labels', async () => {
    const { workspacePath } = critiqueWorkspace('PAN-4341');
    const gate = await applyCritiqueGateForPromotion({
      issueId: 'PAN-4341', workspacePath, doc: makeDoc('PAN-4341'), forced: false, getLabels: async () => ['enhancement'], warn: vi.fn(),
    });
    expect(gate).toMatchObject({ ok: true, result: { kind: 'not-required' } });
  });
});
