/**
 * PAN-6512: complete-planning validates scenario references and promotes the pinned plan.
 * PAN-6732: which of its activity rows reach the operator's feed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';

const route = vi.hoisted(() => ({ projectPath: '', autoSpawn: false }));

vi.mock('../../activity-logger.js', () => ({
  emitActivityEntry: vi.fn(),
  emitActivityTts: vi.fn(),
  emitFinalFailure: vi.fn(async () => true),
}));

vi.mock('../../../dashboard/server/routes/agents.js', () => ({ invalidateAgentsCache: vi.fn() }));
vi.mock('../../../dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ patchIssue: vi.fn() }),
}));
vi.mock('../../agent-enrichment.js', () => ({ countPendingAskUserQuestionsForAgent: async () => 0 }));
vi.mock('../../agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/liveness.js')>()),
  isAlive: async () => ({ alive: false }),
}));
vi.mock('../../planning/plan-critique-io.js', () => ({
  applyCritiqueGateForPromotion: async () => ({ ok: true, result: { ok: true, kind: 'not-required' } }),
}));
vi.mock('../../planning/spawn-planning-session.js', () => ({
  resolveAutoSpawnOnFinalize: async () => route.autoSpawn,
}));
vi.mock('../../remote/remote-agents.js', () => ({ loadRemoteAgentState: () => null }));
vi.mock('../../tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tracker-utils.js')>()),
  resolveGitHubIssue: () => ({ isGitHub: true, owner: 'example', repo: 'app', number: 6512 }),
  resolveTrackerType: () => 'github',
}));
vi.mock('../../issue-home.js', () => ({ requireIssueHome: () => null, requireIssueProjectPath: () => route.projectPath }));

vi.mock('../../xbrief/factory-cases-load.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../xbrief/factory-cases-load.js')>();
  return { ...actual, checkPlanScenarios: vi.fn(actual.checkPlanScenarios) };
});

vi.mock('../../pan-dir/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../pan-dir/index.js')>();
  return { ...actual, writeSpecForIssue: vi.fn(actual.writeSpecForIssue) };
});

import { completePlanningArtifacts, completePlanningForIssue } from '../planning-promotion.js';
import { emitActivityEntry, emitFinalFailure } from '../../activity-logger.js';
import { checkPlanScenarios } from '../../xbrief/factory-cases-load.js';
import { writeSpecForIssue } from '../../pan-dir/index.js';
import { PlanQualityLintError, type QualityIssue } from '../../xbrief/quality-lint.js';
import type { XBriefDocument } from '../../xbrief/types.js';

const ISSUE_ID = 'PAN-6512';
const DIGEST = `sha256:${'e'.repeat(64)}`;
let root: string;

function makeDoc(scenario?: string): XBriefDocument {
  const acMetadata = (extra: Record<string, unknown> = {}) => ({ kind: 'acceptance_criterion', ...extra });
  return {
    xBRIEFInfo: { version: '0.5', created: '2026-05-16T00:00:00.000Z' },
    plan: {
      id: ISSUE_ID,
      title: 'Scenario promotion',
      status: 'draft',
      metadata: { docsJustification: 'Promotion-mechanics fixture; documentation coverage is exercised in the quality-lint suite' },
      items: [{
        id: 'item-1',
        title: 'Promote spec',
        status: 'pending',
        narrative: { Action: 'Promote the finalized spec into the project planning directory' },
        metadata: { requiresInspection: false, files_scope: ['.pan/spec.vbrief.json'], files_scope_confidence: 'high', readiness: 'ready' },
        subItems: [
          { id: 'item-1.ac1', title: 'The project spec directory stores the promoted xBRIEF', status: 'pending', metadata: acMetadata(scenario ? { scenario } : {}) },
          { id: 'item-1.ac2', title: 'The promoted xBRIEF persists proposed status', status: 'pending', metadata: acMetadata() },
        ],
      }],
      edges: [],
    },
  };
}

function makeWorkspace(doc: XBriefDocument): { projectPath: string; workspacePath: string } {
  const workspacePath = join(root, 'workspaces', `feature-${ISSUE_ID.toLowerCase()}`);
  mkdirSync(join(workspacePath, '.pan'), { recursive: true });
  writeFileSync(join(workspacePath, '.pan', 'spec.vbrief.json'), JSON.stringify(doc, null, 2));
  return { projectPath: root, workspacePath };
}

/** PAN-6955: a doc whose item's files_scope is the given entries, not least the known glob the other fixtures use. */
function makeScopeDoc(filesScope: string[]): XBriefDocument {
  const doc = makeDoc();
  doc.plan.items[0]!.metadata!.files_scope = filesScope;
  return doc;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'planning-promotion-scenarios-'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.mocked(checkPlanScenarios).mockClear();
  vi.mocked(writeSpecForIssue).mockClear();
  vi.mocked(emitActivityEntry).mockClear();
  vi.mocked(emitFinalFailure).mockClear();
  route.projectPath = root;
  route.autoSpawn = false;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

describe('completePlanningArtifacts scenario check (PAN-6512)', () => {
  it('rejects with PlanQualityLintError carrying the scenario issues and writes no spec', async () => {
    const issues: QualityIssue[] = [{ itemId: 'item-1', rule: 'scenario-unknown', message: 'AC "item-1.ac1" scenario "checkout.absent": not found.', severity: 'error' }];
    vi.mocked(checkPlanScenarios).mockImplementationOnce(async (_workspace, doc) => ({ issues, doc, pins: new Map(), manifest: null }));
    const { projectPath, workspacePath } = makeWorkspace(makeDoc('checkout.absent'));

    const failure = await completePlanningArtifacts({ projectPath, workspacePath, issueId: ISSUE_ID }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PlanQualityLintError);
    expect((failure as PlanQualityLintError).issues).toEqual(issues);
    expect(writeSpecForIssue).toHaveBeenCalledTimes(0);
    expect(readdirSync(join(workspacePath, '.pan'))).not.toContain('specs');
  });

  it('promotes the pinned document the scenario check returns', async () => {
    vi.mocked(checkPlanScenarios).mockImplementationOnce(async (_workspace, doc) => {
      const pinned = structuredClone(doc);
      pinned.plan.items[0]!.subItems![0]!.metadata!.scenarioDigest = DIGEST;
      return { issues: [], doc: pinned, pins: new Map([['item-1\u0000item-1.ac1', DIGEST]]), manifest: null };
    });
    const { projectPath, workspacePath } = makeWorkspace(makeDoc('checkout.guest-pays'));

    await completePlanningArtifacts({ projectPath, workspacePath, issueId: ISSUE_ID });

    expect(writeSpecForIssue).toHaveBeenCalledTimes(1);
    const written = vi.mocked(writeSpecForIssue).mock.calls[0]![1] as XBriefDocument;
    expect(written.plan.items[0]!.subItems![0]!.metadata).toEqual({ kind: 'acceptance_criterion', scenario: 'checkout.guest-pays', scenarioDigest: DIGEST });
    // CodeRabbit 4907288735: the pins also land in the workspace draft, so a later completion compares against them.
    const draft = JSON.parse(readFileSync(join(workspacePath, '.pan', 'spec.vbrief.json'), 'utf8')) as XBriefDocument;
    expect(draft.plan.items[0]!.subItems![0]!.metadata?.scenarioDigest).toBe(DIGEST);
  });

  it('promotes a plan without references as the unchanged workspace document', async () => {
    const doc = makeDoc();
    const { projectPath, workspacePath } = makeWorkspace(doc);

    await completePlanningArtifacts({ projectPath, workspacePath, issueId: ISSUE_ID });

    expect(checkPlanScenarios).toHaveBeenCalledTimes(1);
    const checked = await vi.mocked(checkPlanScenarios).mock.results[0]!.value;
    expect(checked.manifest).toBeNull();
    const written = vi.mocked(writeSpecForIssue).mock.calls[0]![1];
    expect(written).toBe(vi.mocked(checkPlanScenarios).mock.calls[0]![1]);
    expect(written).toEqual(doc);
    expect(readFileSync(join(workspacePath, '.pan', 'spec.vbrief.json'), 'utf8')).toBe(JSON.stringify(doc, null, 2));
  });
});

describe('completePlanningForIssue activity rows (PAN-6732)', () => {
  const complete = () => completePlanningForIssue({
    request: {},
    id: ISSUE_ID,
    body: { skipKill: true },
    eventStore: { append: () => Effect.void },
    linear: {},
    lifecycle: { removeLabel: () => Effect.void, addLabel: () => Effect.void },
  });
  const writePrd = (workspacePath: string) => {
    mkdirSync(join(workspacePath, '.pan', 'drafts'), { recursive: true });
    writeFileSync(join(workspacePath, '.pan', 'drafts', `${ISSUE_ID.toLowerCase()}.md`), 'A requirement.\n'.repeat(60));
  };
  const rows = () => vi.mocked(emitActivityEntry).mock.calls.map(([row]) => row);
  const phases = () => rows().filter((row) => row.message.startsWith('complete-planning.phase='));
  const answerStart = (status: number, body: Record<string, unknown>) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));
  };

  it('prdGate failing 6 times then succeeding emits no feed error', async () => {
    const { workspacePath } = makeWorkspace(makeDoc());
    for (let attempt = 0; attempt < 6; attempt += 1) expect((await complete()).status).toBe(422);
    expect(phases().map((row) => [row.message, row.level])).toEqual(Array(6).fill(['complete-planning.phase=prdGate', 'error']));

    writePrd(workspacePath);
    expect((await complete()).status).toBe(200);

    expect(emitFinalFailure).not.toHaveBeenCalled();
    expect(rows().filter((row) => row.audience === 'feed')).toEqual([]);
  });

  it('complete-planning phase rows are diagnostic', async () => {
    writePrd(makeWorkspace(makeDoc()).workspacePath);

    expect((await complete()).status).toBe(200);

    expect(phases().map((row) => row.message)).toEqual(expect.arrayContaining([
      'complete-planning.phase=prdGate', 'complete-planning.phase=specWrite', 'complete-planning.phase=terminal',
    ]));
    expect(new Set(phases().map((row) => row.audience))).toEqual(new Set(['diagnostic']));
    expect(rows().filter((row) => !phases().includes(row))).toEqual([expect.objectContaining({
      audience: 'timeline', message: `${ISSUE_ID} planning complete — ready for work`,
    })]);
  });

  it('a start refusal nothing retries is one final failure', async () => {
    writePrd(makeWorkspace(makeDoc()).workspacePath);
    route.autoSpawn = true;
    answerStart(409, { success: false, error: 'Workspace has uncommitted changes' });

    expect((await complete()).status).toBe(200);

    expect(emitFinalFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      operation: 'agent-start', issueId: ISSUE_ID, message: expect.stringContaining('Workspace has uncommitted changes'),
    }));
  });

  it('a start deacon-lite will retry is no final failure', async () => {
    writePrd(makeWorkspace(makeDoc()).workspacePath);
    route.autoSpawn = true;
    answerStart(429, { success: false, error: 'Agent ceiling reached', guardrails: { warnings: [] } });

    expect((await complete()).status).toBe(200);

    expect(emitFinalFailure).not.toHaveBeenCalled();
    expect(rows().filter((row) => !phases().includes(row))).toEqual([expect.objectContaining({
      audience: 'timeline', message: expect.stringContaining('retried for up to 2 hours'),
    })]);
  });
});

function responseJson(response: { body: unknown }): Record<string, unknown> {
  const payload = response.body as { body?: Uint8Array } | null;
  const text = payload?.body ? new TextDecoder().decode(payload.body) : '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

describe('promotion files_scope path kind (PAN-6955)', () => {
  // hooks/stop-hook is not in KNOWN_EXTENSIONLESS_FILES, so these exercise the scopeKind wiring.
  const writePrd = (workspacePath: string) => {
    mkdirSync(join(workspacePath, '.pan', 'drafts'), { recursive: true });
    writeFileSync(join(workspacePath, '.pan', 'drafts', `${ISSUE_ID.toLowerCase()}.md`), 'A requirement.\n'.repeat(60));
  };
  const complete = () => completePlanningForIssue({
    request: {},
    id: ISSUE_ID,
    body: { skipKill: true },
    eventStore: { append: () => Effect.void },
    linear: {},
    lifecycle: { removeLabel: () => Effect.void, addLabel: () => Effect.void },
  });

  // Nested under .pan so the workspace stays a PRE_WORKTREE_METADATA_DIRS-only
  // dir (worktree-ops.ts): a top-level fixture dir would make completePlanningForIssue
  // take the real-git-repo path, which needs a registered project.
  it('completePlanningArtifacts writes the spec for an existing file', async () => {
    const { projectPath, workspacePath } = makeWorkspace(makeScopeDoc(['.pan/hooks/stop-hook']));
    mkdirSync(join(workspacePath, '.pan', 'hooks'), { recursive: true });
    writeFileSync(join(workspacePath, '.pan', 'hooks', 'stop-hook'), '#!/bin/sh\n');

    await completePlanningArtifacts({ projectPath, workspacePath, issueId: ISSUE_ID });

    expect(writeSpecForIssue).toHaveBeenCalledTimes(1);
  });

  it('completePlanningForIssue returns 200 for an existing file at that path', async () => {
    const { workspacePath } = makeWorkspace(makeScopeDoc(['.pan/hooks/stop-hook']));
    mkdirSync(join(workspacePath, '.pan', 'hooks'), { recursive: true });
    writeFileSync(join(workspacePath, '.pan', 'hooks', 'stop-hook'), '#!/bin/sh\n');
    writePrd(workspacePath);

    const response = await complete();

    expect(response.status).toBe(200);
  });

  it('completePlanningForIssue returns 422 naming files-scope-broad for a directory at that path', async () => {
    const { workspacePath } = makeWorkspace(makeScopeDoc(['.pan/hooks/stop-hook']));
    mkdirSync(join(workspacePath, '.pan', 'hooks', 'stop-hook'), { recursive: true });
    writePrd(workspacePath);

    const response = await complete();

    expect(response.status).toBe(422);
    expect(JSON.stringify(responseJson(response))).toContain('files-scope-broad');
  });
});
