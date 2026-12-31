/**
 * PAN-6516: finalize checks the workflow pin before the scenario check and stamps its digest and snapshot.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

const exits: number[] = [];
vi.mock('../../exit.js', () => ({
  exitCli: vi.fn(async (code: number) => {
    exits.push(code);
  }),
}));

vi.mock('../../../lib/activity-logger.js', () => ({
  emitActivityEntry: vi.fn(),
  emitActivityTts: vi.fn(),
}));

vi.mock('../../../lib/projects.js', () => ({
  resolveProjectFromIssueSync: () => null,
  findProjectByPath: () => null,
  getProjectSwarmHotspots: () => [],
}));

vi.mock('../../../lib/jev/client.js', () => ({
  assess: vi.fn(),
}));

vi.mock('../../../lib/planning/plan-critique-io.js', () => ({
  isPlanFlagged: vi.fn(async () => false),
  loadCritiqueGateInput: vi.fn(),
}));

/** No `.pan/workflows.json` at the base commit: the built-ins only. */
const fakeDeps = {
  git: async (_repoRoot: string, args: string[]) => (args[0] === 'rev-parse' ? `${'c'.repeat(40)}\n` : ''),
  planHome: (workspacePath: string) => workspacePath,
  baseBranch: () => 'main',
};

vi.mock('../../../lib/xbrief/factory-recipes-load.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/xbrief/factory-recipes-load.js')>();
  return {
    ...actual,
    checkPlanWorkflow: vi.fn((workspacePath: string, doc: Parameters<typeof actual.checkPlanWorkflow>[1]) => actual.checkPlanWorkflow(workspacePath, doc, fakeDeps)),
  };
});

import { planFinalizeCommand } from '../plan-finalize.js';
import { assess } from '../../../lib/jev/client.js';
import { checkPlanWorkflow } from '../../../lib/xbrief/factory-recipes-load.js';
import { EMPTY_PROJECT_WORKFLOWS, resolveWorkflow } from '../../../lib/xbrief/factory-recipes.js';
import { serializeXBriefDocument } from '../../../lib/xbrief/io.js';
import type { XBriefDocument, XBriefItem, XBriefSubItem } from '../../../lib/xbrief/types.js';


function ac(id: string, title: string, metadata: Record<string, unknown> = {}): XBriefSubItem {
  return { id, title, status: 'pending', metadata: { kind: 'acceptance_criterion', ...metadata } };
}

function makeItem(id: string, subs: XBriefSubItem[], stage?: string): XBriefItem {
  return {
    id,
    title: `Implement behavior ${id}`,
    status: 'pending',
    narrative: { Action: 'Implement the behavior with explicit files and verification steps' },
    metadata: {
      ...(stage === undefined ? {} : { stage }),
      kind: 'backend',
      requiresInspection: false,
      files_scope: [`src/${id}.ts`],
      files_scope_confidence: 'high',
      readiness: 'sequential',
    },
    subItems: subs,
  };
}

function makeDoc(items: XBriefItem[], workflow?: Record<string, unknown>): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.5', created: '2026-06-12T00:00:00Z' },
    plan: {
      id: 'PAN-9999',
      title: 'Plan',
      status: 'proposed',
      metadata: { docsJustification: 'Fixture plan; docs coverage is exercised in its own suite', ...(workflow === undefined ? {} : { workflow }) },
      items,
      edges: [],
    },
  };
}

function plainItem(stage?: string): XBriefItem {
  return makeItem('item-1', [
    ac('item-1.ac1', 'Given a valid request then it returns success'),
    ac('item-1.ac2', 'The command rejects invalid requests with a clear error'),
  ], stage);
}

const PRD_DRAFT = Array.from({ length: 22 }, (_, i) => `Line ${i + 1} of the PAN-9999 implementation brief.`).join('\n');

const tmpDirs: string[] = [];

async function makeWorkspace(doc: XBriefDocument): Promise<{ workspace: string; planPath: string }> {
  const root = await mkdtemp(join(tmpdir(), 'plan-finalize-workflow-'));
  tmpDirs.push(root);
  const workspace = join(root, 'feature-pan-9999');
  await mkdir(join(workspace, '.overdeck'), { recursive: true });
  await mkdir(join(workspace, '.pan', 'drafts'), { recursive: true });
  const planPath = join(workspace, '.overdeck', 'spec.vbrief.json');
  await writeFile(planPath, serializeXBriefDocument(doc), 'utf8');
  await writeFile(join(workspace, '.pan', 'drafts', 'PAN-9999.md'), PRD_DRAFT, 'utf8');
  return { workspace, planPath };
}

let consoleLogSpy: ReturnType<typeof vi.spyOn>;
let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  exits.length = 0;
  vi.mocked(assess).mockReset();
  vi.mocked(assess).mockResolvedValue({ status: 'unavailable', reason: 'disabled' });
  vi.mocked(checkPlanWorkflow).mockClear();
  const overdeckHome = await mkdtemp(join(tmpdir(), 'plan-finalize-workflow-home-'));
  tmpDirs.push(overdeckHome);
  vi.stubEnv('OVERDECK_HOME', overdeckHome);
  vi.stubEnv('OVERDECK_DASHBOARD_URL', 'http://127.0.0.1:3011');
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true, message: 'ok' }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  consoleLogSpy.mockRestore();
  consoleErrorSpy.mockRestore();
  await Promise.all(tmpDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function capturedLines(): string[] {
  return [...consoleLogSpy.mock.calls, ...consoleErrorSpy.mock.calls].map(call => String(call[0]));
}

function completePlanningCalls(): number {
  return fetchMock.mock.calls.filter(([url]) => String(url).includes('/complete-planning')).length;
}

function writtenPin(text: string): Record<string, unknown> | undefined {
  return (JSON.parse(text) as XBriefDocument).plan.metadata?.workflow as Record<string, unknown> | undefined;
}

describe('planFinalizeCommand workflow check (PAN-6516)', () => {
  it.each([{ qualityLint: undefined }, { qualityLint: false }])('exits 3 on an unknown workflow version and writes no stamp (qualityLint: $qualityLint)', async ({ qualityLint }) => {
    const { workspace, planPath } = await makeWorkspace(makeDoc([plainItem('reproduce')], { id: 'fix', version: 2 }));
    const before = await readFile(planPath, 'utf8');

    await planFinalizeCommand({ workspace, json: true, ...(qualityLint === false ? { qualityLint } : {}) });

    expect(exits).toEqual([3]);
    const result = consoleLogSpy.mock.calls.map(call => String(call[0])).find(line => line.includes('xBRIEF workflow check failed'));
    expect(result).toBeDefined();
    expect(JSON.parse(result!)).toMatchObject({
      success: false,
      error: 'xBRIEF workflow check failed',
      qualityIssues: [{ rule: 'workflow-unknown-version', message: 'workflow fix has no version 2; available versions: 1' }],
    });
    expect(await readFile(planPath, 'utf8')).toBe(before);
    expect(completePlanningCalls()).toBe(0);
  });

  it('prints the text form of the refusal without --json', async () => {
    const { workspace } = await makeWorkspace(makeDoc([plainItem('reproduce')], { id: 'fix', version: 2 }));

    await planFinalizeCommand({ workspace });

    expect(exits).toEqual([3]);
    expect(capturedLines().some(line => line.includes('✗ xBRIEF workflow check failed:'))).toBe(true);
    expect(capturedLines().some(line => line.includes('workflow-unknown-version'))).toBe(true);
  });

  it('stamps digest and resolved on a valid fix@1 plan and keeps id, version and owner', async () => {
    const { workspace, planPath } = await makeWorkspace(makeDoc([plainItem('reproduce')], { id: 'fix', version: 1, owner: '@payments' }));
    const resolution = resolveWorkflow(EMPTY_PROJECT_WORKFLOWS, 'fix', 1);
    if (resolution.status !== 'resolved') throw new Error('fix@1 must resolve');

    await planFinalizeCommand({ workspace });

    expect(exits).toEqual([]);
    const pin = writtenPin(await readFile(planPath, 'utf8'));
    expect(pin).toMatchObject({ id: 'fix', version: 1, owner: '@payments', digest: resolution.workflow.digest });
    expect((pin?.resolved as { stages: { id: string }[] }).stages.map(stage => stage.id)).toEqual(['reproduce', 'implement', 'review', 'test']);
    expect(capturedLines().some(line => line.includes(`workflow: fix@1 (${resolution.workflow.digest.slice(0, 19)}) stages reproduce → implement → review → test`))).toBe(true);
    expect(completePlanningCalls()).toBe(1);
  });

  it('refuses a plan that pins a workflow but lacks its stage item', async () => {
    const { workspace } = await makeWorkspace(makeDoc([plainItem()], { id: 'fix', version: 1 }));

    await planFinalizeCommand({ workspace });

    expect(exits).toEqual([3]);
    expect(capturedLines().some(line => line.includes('workflow-stage-missing'))).toBe(true);
  });

  it('refuses when the workflow selection changes between the check and the stamp', async () => {
    const doc = makeDoc([plainItem('reproduce')], { id: 'fix', version: 1 });
    const { workspace, planPath } = await makeWorkspace(doc);
    const actual = await vi.importActual<typeof import('../../../lib/xbrief/factory-recipes-load.js')>('../../../lib/xbrief/factory-recipes-load.js');
    vi.mocked(checkPlanWorkflow).mockImplementationOnce(async (workspacePath, checked) => {
      const result = await actual.checkPlanWorkflow(workspacePath, checked, fakeDeps);
      const edited = structuredClone(doc);
      (edited.plan.metadata!.workflow as Record<string, unknown>).id = 'feature';
      await writeFile(planPath, serializeXBriefDocument(edited), 'utf8');
      return result;
    });

    await planFinalizeCommand({ workspace });

    expect(exits).toEqual([3]);
    expect(capturedLines().some(line => line.includes('xBRIEF workflow selection changed while finalize was running'))).toBe(true);
    expect(writtenPin(await readFile(planPath, 'utf8'))).toEqual({ id: 'feature', version: 1 });
    expect(completePlanningCalls()).toBe(0);
  });

  it('finalizes a plan without a workflow exactly as before', async () => {
    const { workspace, planPath } = await makeWorkspace(makeDoc([plainItem()]));

    await planFinalizeCommand({ workspace });

    expect(exits).toEqual([]);
    expect(checkPlanWorkflow).toHaveBeenCalledTimes(1);
    expect(writtenPin(await readFile(planPath, 'utf8'))).toBeUndefined();
    expect(capturedLines().some(line => line.startsWith('workflow:'))).toBe(false);
    expect(completePlanningCalls()).toBe(1);
  });
});
