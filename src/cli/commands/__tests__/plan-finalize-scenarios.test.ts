/**
 * PAN-6512: finalize validates protected scenario references and pins their digests.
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

vi.mock('../../../lib/xbrief/factory-cases-load.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/xbrief/factory-cases-load.js')>();
  return { ...actual, checkPlanScenarios: vi.fn(actual.checkPlanScenarios) };
});

import { planFinalizeCommand, stampPlanForFinalization } from '../plan-finalize.js';
import { assess } from '../../../lib/jev/client.js';
import { checkPlanScenarios } from '../../../lib/xbrief/factory-cases-load.js';
import { scenarioPinKey } from '../../../lib/xbrief/factory-cases.js';
import { serializeXBriefDocument } from '../../../lib/xbrief/io.js';
import type { XBriefDocument, XBriefItem, XBriefSubItem } from '../../../lib/xbrief/types.js';

const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;

function ac(id: string, title: string, metadata: Record<string, unknown> = {}): XBriefSubItem {
  return { id, title, status: 'pending', metadata: { kind: 'acceptance_criterion', ...metadata } };
}

function makeItem(id: string, subs: XBriefSubItem[]): XBriefItem {
  return {
    id,
    title: `Implement behavior ${id}`,
    status: 'pending',
    narrative: { Action: 'Implement the behavior with explicit files and verification steps' },
    metadata: {
      kind: 'backend',
      requiresInspection: false,
      files_scope: [`src/${id}.ts`],
      files_scope_confidence: 'high',
      readiness: 'sequential',
    },
    subItems: subs,
  };
}

function makeDoc(items: XBriefItem[]): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.5', created: '2026-06-12T00:00:00Z' },
    plan: {
      id: 'PAN-9999',
      title: 'Plan',
      status: 'proposed',
      metadata: { docsJustification: 'Fixture plan; docs coverage is exercised in its own suite' },
      items,
      edges: [],
    },
  };
}

function plainItem(): XBriefItem {
  return makeItem('item-1', [
    ac('item-1.ac1', 'Given a valid request then it returns success'),
    ac('item-1.ac2', 'The command rejects invalid requests with a clear error'),
  ]);
}

const PRD_DRAFT = Array.from({ length: 22 }, (_, i) => `Line ${i + 1} of the PAN-9999 implementation brief.`).join('\n');

const tmpDirs: string[] = [];

async function makeWorkspace(doc: XBriefDocument): Promise<{ workspace: string; planPath: string }> {
  const root = await mkdtemp(join(tmpdir(), 'plan-finalize-scenarios-'));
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
  vi.mocked(checkPlanScenarios).mockClear();
  const overdeckHome = await mkdtemp(join(tmpdir(), 'plan-finalize-scenarios-home-'));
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

describe('stampPlanForFinalization scenario pins (PAN-6512)', () => {
  it('writes scenarioDigest onto exactly the named sub-items', async () => {
    const doc = makeDoc([
      makeItem('checkout', [ac('shared.ac1', 'Given a guest cart then checkout returns an order', { scenario: 'checkout.guest-pays' })]),
      makeItem('search', [
        ac('shared.ac1', 'Given a query then search returns results', { scenario: 'search.finds-item' }),
        ac('search.ac2', 'Given no query then search returns nothing'),
      ]),
    ]);
    const { planPath } = await makeWorkspace(doc);

    stampPlanForFinalization(planPath, 'PAN-9999', 'automatic', new Map([
      [scenarioPinKey('checkout', 'shared.ac1'), DIGEST_A],
      [scenarioPinKey('search', 'shared.ac1'), DIGEST_B],
    ]));

    const written = JSON.parse(await readFile(planPath, 'utf8')) as XBriefDocument;
    const metadata = written.plan.items.flatMap(item => (item.subItems ?? []).map(sub => sub.metadata));
    expect(metadata).toEqual([
      { kind: 'acceptance_criterion', scenario: 'checkout.guest-pays', scenarioDigest: DIGEST_A },
      { kind: 'acceptance_criterion', scenario: 'search.finds-item', scenarioDigest: DIGEST_B },
      { kind: 'acceptance_criterion' },
    ]);
  });

  it('without pins writes the same bytes as before apart from the fields it always stamps', async () => {
    const doc = makeDoc([plainItem()]);
    const { planPath } = await makeWorkspace(doc);

    stampPlanForFinalization(planPath, 'PAN-9999');

    const text = await readFile(planPath, 'utf8');
    const written = JSON.parse(text) as XBriefDocument;
    const expected = structuredClone(doc);
    expected.plan.metadata = { ...expected.plan.metadata, canonicalFilename: written.plan.metadata?.canonicalFilename, promotionIntent: 'automatic' };
    expected.plan.status = 'proposed';
    expected.plan.sequence = 1;
    expected.plan.updated = written.plan.updated;
    expected.xBRIEFInfo.updated = written.xBRIEFInfo.updated;
    expect(text).toBe(serializeXBriefDocument(expected));
    expect(text).not.toContain('scenarioDigest');
  });
});

describe('planFinalizeCommand scenario check (PAN-6512)', () => {
  it.each([{ qualityLint: undefined }, { qualityLint: false }])('exits 3 on an unknown scenario and never promotes (qualityLint: $qualityLint)', async ({ qualityLint }) => {
    vi.mocked(checkPlanScenarios).mockImplementationOnce(async (_workspace, doc) => ({
      issues: [{ itemId: 'item-1', rule: 'scenario-unknown', message: 'AC "item-1.ac1" scenario "checkout.absent": not found.', severity: 'error' }],
      doc,
      pins: new Map(),
      manifest: null,
    }));
    const { workspace } = await makeWorkspace(makeDoc([plainItem()]));

    await planFinalizeCommand({ workspace, ...(qualityLint === false ? { qualityLint } : {}) });

    expect(exits).toEqual([3]);
    expect(capturedLines().some(line => line.includes('xBRIEF scenario check failed'))).toBe(true);
    expect(completePlanningCalls()).toBe(0);
  });

  it('finalizes a plan without references exactly as before', async () => {
    const { workspace, planPath } = await makeWorkspace(makeDoc([plainItem()]));

    await planFinalizeCommand({ workspace });

    expect(exits).toEqual([]);
    expect(checkPlanScenarios).toHaveBeenCalledTimes(1);
    expect(await readFile(planPath, 'utf8')).not.toContain('scenarioDigest');
    expect(completePlanningCalls()).toBe(1);
    expect(capturedLines().some(line => line.includes('scenario references'))).toBe(false);
  });

  it('refuses when the scenario references change between the check and the stamp (CodeRabbit 4907288729)', async () => {
    const doc = makeDoc([makeItem('checkout', [
      ac('checkout.ac1', 'Given a guest cart then checkout returns an order', { scenario: 'checkout.guest-pays' }),
      ac('checkout.ac2', 'Given an empty cart then checkout rejects the order'),
    ])]);
    const { workspace, planPath } = await makeWorkspace(doc);
    vi.mocked(checkPlanScenarios).mockImplementationOnce(async (_workspace, checked) => {
      const edited = structuredClone(doc);
      edited.plan.items[0]!.subItems![0]!.metadata!.scenario = 'search.finds-item';
      await writeFile(planPath, serializeXBriefDocument(edited), 'utf8');
      return { issues: [], doc: checked, pins: new Map([[scenarioPinKey('checkout', 'checkout.ac1'), DIGEST_A]]), manifest: null };
    });

    await planFinalizeCommand({ workspace });

    expect(exits).toEqual([3]);
    expect(capturedLines().some(line => line.includes('scenario references changed while finalize was running'))).toBe(true);
    expect(await readFile(planPath, 'utf8')).not.toContain('scenarioDigest');
    expect(completePlanningCalls()).toBe(0);
  });
});
