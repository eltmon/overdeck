/**
 * PAN-6516: complete-planning checks the workflow pin before the scenario check and promotes the stamped plan.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';

const testState = vi.hoisted(() => ({ projectPath: '' }));

vi.mock('../../activity-logger.js', () => ({
  emitActivityEntry: vi.fn(),
  emitActivityTts: vi.fn(),
}));

/** No `.pan/workflows.json` at the base commit: the built-ins only. */
const fakeDeps = {
  git: async (_repoRoot: string, args: string[]) => (args[0] === 'rev-parse' ? `${'c'.repeat(40)}\n` : ''),
  planHome: (workspacePath: string) => workspacePath,
  baseBranch: () => 'main',
};

vi.mock('../../xbrief/factory-recipes-load.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../xbrief/factory-recipes-load.js')>();
  return {
    ...actual,
    checkPlanFactoryPolicy: vi.fn((workspacePath: string, doc: Parameters<typeof actual.checkPlanFactoryPolicy>[1]) => actual.checkPlanFactoryPolicy(workspacePath, doc, fakeDeps)),
  };
});

vi.mock('../../xbrief/factory-cases-load.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../xbrief/factory-cases-load.js')>();
  return { ...actual, checkPlanScenarios: vi.fn(actual.checkPlanScenarios) };
});

vi.mock('../../pan-dir/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../pan-dir/index.js')>();
  return {
    ...actual,
    writeSpecForIssue: vi.fn(actual.writeSpecForIssue),
    promoteWorkspacePrdDraft: () => Effect.succeed({ promoted: false, reason: 'no draft' }),
  };
});

// The complete-planning route reads these before its xBRIEF checks.
vi.mock('../../agent-enrichment.js', () => ({ countPendingAskUserQuestionsForAgent: async () => 0 }));
vi.mock('../../remote/remote-agents.js', () => ({ loadRemoteAgentState: () => null }));
vi.mock('../../planning/spawn-planning-session.js', () => ({ resolveAutoSpawnOnFinalize: async () => false }));
vi.mock('../../issue-home.js', () => ({ requireIssueHome: () => null, requireIssueProjectPath: () => testState.projectPath }));

import { completePlanningArtifacts, completePlanningAutoSpawn, completePlanningForIssue } from '../planning-promotion.js';
import { checkPlanScenarios } from '../../xbrief/factory-cases-load.js';
import { writeSpecForIssue } from '../../pan-dir/index.js';
import { EMPTY_PROJECT_WORKFLOWS, resolveWorkflow } from '../../xbrief/factory-recipes.js';
import { PlanQualityLintError } from '../../xbrief/quality-lint.js';
import type { XBriefDocument } from '../../xbrief/types.js';
import { journalHandoffStoodDown } from '../planning-handoff-journal.js';
import { readPipelineJournal } from '../../cloister/pipeline-journal.js';

const ISSUE_ID = 'PAN-6516';
let root: string;

function makeDoc(workflow?: Record<string, unknown>): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.5', created: '2026-05-16T00:00:00.000Z' },
    plan: {
      id: ISSUE_ID,
      title: 'Workflow promotion',
      status: 'draft',
      metadata: {
        docsJustification: 'Promotion-mechanics fixture; documentation coverage is exercised in the quality-lint suite',
        ...(workflow === undefined ? {} : { workflow }),
      },
      items: [{
        id: 'item-1',
        title: 'Reproduce the defect',
        status: 'pending',
        narrative: { Action: 'Reproduce the defect with a failing regression test before the fix' },
        metadata: { stage: 'reproduce', requiresInspection: false, files_scope: ['src/fix.ts'], files_scope_confidence: 'high', readiness: 'ready' },
        subItems: [
          { id: 'item-1.ac1', title: 'The regression test fails before the fix', status: 'pending', metadata: { kind: 'acceptance_criterion' } },
          { id: 'item-1.ac2', title: 'The regression test passes after the fix', status: 'pending', metadata: { kind: 'acceptance_criterion' } },
        ],
      }],
      edges: [],
    },
  };
}

function makeWorkspace(doc: XBriefDocument): { projectPath: string; workspacePath: string; planPath: string } {
  testState.projectPath = root;
  const workspacePath = join(root, 'workspaces', `feature-${ISSUE_ID.toLowerCase()}`);
  mkdirSync(join(workspacePath, '.pan'), { recursive: true });
  const planPath = join(workspacePath, '.pan', 'spec.vbrief.json');
  writeFileSync(planPath, JSON.stringify(doc, null, 2));
  return { projectPath: root, workspacePath, planPath };
}

function responseJson(response: { body: unknown }): Record<string, unknown> {
  const payload = response.body as { body?: Uint8Array } | null;
  const text = payload?.body ? new TextDecoder().decode(payload.body) : '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

function routeRequest() {
  return {
    request: {},
    id: ISSUE_ID,
    body: { noPrd: true, skipKill: true, autoSpawn: false },
    eventStore: { append: vi.fn(() => Effect.void) },
    linear: {},
    lifecycle: { removeLabel: vi.fn(() => Effect.void), addLabel: vi.fn(() => Effect.void) },
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'planning-promotion-workflow-'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.mocked(checkPlanScenarios).mockClear();
  vi.mocked(writeSpecForIssue).mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('completePlanningArtifacts workflow check (PAN-6516)', () => {
  it('rejects an unknown workflow version with PlanQualityLintError and writes no spec', async () => {
    const { projectPath, workspacePath } = makeWorkspace(makeDoc({ id: 'fix', version: 2 }));

    const failure = await completePlanningArtifacts({ projectPath, workspacePath, issueId: ISSUE_ID }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PlanQualityLintError);
    expect((failure as PlanQualityLintError).issues).toEqual([{
      itemId: null,
      rule: 'workflow-unknown-version',
      message: 'workflow fix has no version 2; available versions: 1',
      severity: 'error',
    }]);
    expect(checkPlanScenarios).toHaveBeenCalledTimes(0);
    expect(writeSpecForIssue).toHaveBeenCalledTimes(0);
    expect(readdirSync(join(workspacePath, '.pan'))).not.toContain('specs');
  });

  it('promotes the stamped document and writes it back to the workspace draft', async () => {
    const { projectPath, workspacePath, planPath } = makeWorkspace(makeDoc({ id: 'fix', version: 1 }));
    const resolution = resolveWorkflow(EMPTY_PROJECT_WORKFLOWS, 'fix', 1);
    if (resolution.status !== 'resolved') throw new Error('fix@1 must resolve');

    await completePlanningArtifacts({ projectPath, workspacePath, issueId: ISSUE_ID });

    expect(writeSpecForIssue).toHaveBeenCalledTimes(1);
    const written = vi.mocked(writeSpecForIssue).mock.calls[0]![1] as XBriefDocument;
    const pin = written.plan.metadata?.workflow as Record<string, unknown>;
    expect(pin).toMatchObject({ id: 'fix', version: 1, digest: resolution.workflow.digest });
    expect((pin.resolved as { stages: { id: string }[] }).stages.map((stage) => stage.id)).toEqual(['reproduce', 'implement', 'review', 'test']);
    const draft = JSON.parse(readFileSync(planPath, 'utf8')) as XBriefDocument;
    expect(draft.plan.metadata?.workflow).toEqual(pin);
  });
});

describe('complete-planning route workflow check (PAN-6516)', () => {
  it('answers 422 with the workflow issues for an unknown version', async () => {
    makeWorkspace(makeDoc({ id: 'fix', version: 2 }));

    const response = await completePlanningForIssue(routeRequest());

    expect(response.status).toBe(422);
    expect(responseJson(response)).toEqual({
      error: 'xBRIEF workflow check failed',
      qualityIssues: [{ itemId: null, rule: 'workflow-unknown-version', message: 'workflow fix has no version 2; available versions: 1', severity: 'error' }],
    });
  });

  it('still answers 422 with the scenario error for a scenario-only failure', async () => {
    makeWorkspace(makeDoc());
    const issues = [{ itemId: 'item-1', rule: 'scenario-unknown', message: 'AC "item-1.ac1" scenario "checkout.absent": not found.', severity: 'error' as const }];
    vi.mocked(checkPlanScenarios).mockImplementationOnce(async (_workspace, doc) => ({ issues, doc, pins: new Map(), manifest: null }));

    const response = await completePlanningForIssue(routeRequest());

    expect(response.status).toBe(422);
    expect(responseJson(response)).toEqual({ error: 'xBRIEF scenario check failed', qualityIssues: issues });
  });
});

describe('post-planning auto-start under a workflow approval hold (PAN-6516)', () => {
  const answer = (status: number, body: Record<string, unknown>) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  const autoSpawn = (fetchImpl: typeof fetch) => completePlanningAutoSpawn({
    issueId: 'PAN-1',
    autoSpawn: true,
    fetchImpl,
    dashboardOrigin: 'http://127.0.0.1:3011',
    readAgentState: () => null,
  });

  it('classifies the approval refusal as approval-required, not a failure', async () => {
    const error = 'PAN-1 needs an operator before work starts: workflow feature@1 requires operator approval of design.';
    const result = await autoSpawn(answer(403, { success: false, code: 'workflow-approval-required', workflowApprovalRequired: true, error }));
    expect(result).toMatchObject({ workAgentSpawned: false, workAgentSkipReason: 'approval-required', workAgentError: error, workAgentHttpStatus: 403 });
    expect(result?.workAgentDeferred).toBeUndefined();
  });

  it('stands down a 409 budget-paused auto-start as an operator hold, journaling no planning.failed (PAN-6517)', async () => {
    const error = 'PAN-1 is paused by its project budget (spent $10.00 plus $0.00 in flight of $10.00).';
    const result = await autoSpawn(answer(409, { success: false, code: 'budget-paused', budgetPaused: true, holdIds: ['h1'], reasons: ['spend-exhausted'], error }));
    expect(result).toMatchObject({ workAgentSpawned: false, workAgentSkipReason: 'approval-required', workAgentError: error, workAgentHttpStatus: 409 });
    expect(result?.workAgentDeferred).toBeUndefined();
    const workspace = mkdtempSync(join(tmpdir(), 'pan-6517-standdown-'));
    try {
      journalHandoffStoodDown(workspace, 'PAN-1', result!);
      const entries = readPipelineJournal(workspace);
      expect(entries.at(-1)).toMatchObject({ type: 'handoff.abandoned', data: { outcome: 'stood-down' } });
      expect(String(entries.at(-1)?.data?.['reason'])).toContain(error);
      expect(entries.some((entry) => entry.type === 'planning.failed')).toBe(false);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('still classifies any other 403 as unauthorized', async () => {
    const result = await autoSpawn(answer(403, { error: 'Forbidden' }));
    expect(result).toMatchObject({ workAgentSpawned: false, workAgentSkipReason: 'unauthorized' });
  });
});
