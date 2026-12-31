/**
 * PAN-6395: GET /api/backlog/next returns what may start now and why the rest
 * waits, and GET /api/backlog/issue-state carries the pickup constraint.
 * Harness from backlog-sequence.test.ts.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  parseSequenceMdCalls: 0,
  loadIssueStatesForProject: vi.fn(),
  execFile: vi.fn(),
  isFlywheelAutoPickupBacklog: vi.fn(() => false),
  issues: [] as Array<Record<string, unknown>>,
  maxAgents: 3 as number | undefined,
  projects: [] as Array<{ key: string; config: { path: string } }>,
  agentsDir: '',
  peekMergeLanding: vi.fn((_issue: string): { state: 'merged' } | null => null),
}));

// PAN-7353: the listing peek of an open prerequisite; no test reaches a forge.
vi.mock('../../../../src/lib/orders/merge-landing.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/orders/merge-landing.js')>()),
  peekMergeLanding: mocks.peekMergeLanding,
}));

// Tripwire: the route must not derive per-issue FR-6 state. If the import and
// the call ever come back, this mock intercepts it and the assertions fail.
vi.mock('../../../../src/dashboard/server/services/derived-issue-state.js', () => ({
  loadIssueStatesForProject: mocks.loadIssueStatesForProject,
}));

vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getIssues: () => mocks.issues }),
}));

// The lookups and the order-book reads reach the issue service through a CJS
// require that vi.mock does not intercept, so the test hands them its issues.
function labelsOf(id: string): string[] {
  const row = mocks.issues.find((entry) => entry['identifier'] === id.toUpperCase());
  return ((row?.['labels'] as Array<{ name: string }> | undefined) ?? []).map((label) => label.name);
}
function issueStates(ids: readonly string[]): Map<string, { issue: string; open: boolean; parked: boolean }> {
  return new Map(ids.flatMap((id) => {
    const row = mocks.issues.find((entry) => entry['identifier'] === id.toUpperCase());
    return row ? [[id.toUpperCase(), { issue: id.toUpperCase(), open: row['state'] !== 'closed', parked: labelsOf(id).includes('parked') }] as const] : [];
  }));
}
vi.mock('../../../../src/lib/backlog/lookups.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/backlog/lookups.js')>();
  return {
    ...actual,
    buildClassifyLookups: (root: string, opts: Parameters<typeof actual.buildClassifyLookups>[1] = {}) =>
      actual.buildClassifyLookups(root, { labels: labelsOf, issueStates, ...opts }),
  };
});
vi.mock('../../../../src/lib/orders/resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/orders/resolver.js')>();
  return {
    ...actual,
    liveOrderIssueLookup: (ids: readonly string[]) => issueStates(ids),
    backfillUnknownOrderIssues: async () => undefined,
    readBookSpanningLandings: (books: Parameters<typeof actual.readBookSpanningLandings>[0]) =>
      actual.readBookSpanningLandings(books, issueStates),
  };
});

vi.mock('../../../../src/lib/config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/config-yaml.js')>()),
  loadConfigSync: () => ({ config: { roles: { flywheel: { maxAgents: mocks.maxAgents } } } }),
}));

vi.mock('../../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/projects.js')>()),
  listProjectsSync: () => mocks.projects,
  resolveProjectPath: (config: { path: string }) => config.path,
  findProjectByPath: () => null,
  // PAN-1999: issue-keyed routes resolve the issue's project; keep them on the cwd.
  resolveProjectFromIssue: () => Effect.succeed(null),
  resolveProjectFromIssueSync: () => null,
  resolveProjectKeyForCwdAsync: async () => null,
}));

vi.mock('../../../../src/lib/paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/paths.js')>()),
  get AGENTS_DIR() { return mocks.agentsDir; },
}));

// Side-effect-heavy route deps the GET sequence path never touches.
vi.mock('../../../../src/lib/backlog/sequencer-agent.js', () => ({
  LEGACY_SEQUENCER_AGENT_ID: 'sequencer-runner',
  sequencerProjectKeyForRoot: vi.fn(async () => 'overdeck'),
  getSequencerRunStatus: vi.fn(),
  spawnSequencerAgent: vi.fn(),
}));
vi.mock('../../../../src/dashboard/server/routes/jsonl-resolver.js', () => ({
  resolvePiSessionPath: vi.fn(),
}));
vi.mock('../../../../src/lib/backlog/label-ops.js', () => ({
  applyIssueVetoedLabel: vi.fn(), removeIssueVetoedLabel: vi.fn(),
  applyIssueReadyLabel: vi.fn(), removeIssueReadyLabel: vi.fn(),
  applyIssueParkedLabel: vi.fn(),
  applyIssueBlocksMainLabel: vi.fn(), removeIssueBlocksMainLabel: vi.fn(),
  applyIssueReleasedLabel: vi.fn(), removeIssueReleasedLabel: vi.fn(),
  applyIssueObjectionLabel: vi.fn(), removeIssueObjectionLabel: vi.fn(),
}));
vi.mock('../../../../src/lib/overdeck/control-settings.js', () => ({
  isFlywheelAutoPickupBacklog: () => mocks.isFlywheelAutoPickupBacklog(),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: mocks.execFile,
}));

vi.mock('../../../../src/dashboard/server/routes/dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/dashboard/server/routes/dashboard-auth.js')>()),
  rejectUnsafeDashboardMutationRequest: () => null,
}));

// PAN-6440: count parses to prove the route reuses an unchanged sequence.md.
vi.mock('../../../../src/lib/backlog/sequence-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/backlog/sequence-io.js')>();
  return {
    ...actual,
    parseSequenceMd: (markdown: string) => {
      mocks.parseSequenceMdCalls += 1;
      return actual.parseSequenceMd(markdown);
    },
  };
});

import { setBlockerLandingSource } from '../../../../src/lib/orders/blocker-landing-source.js';
import { backlogRouteLayer } from '../../../../src/dashboard/server/routes/backlog.js';
import type { BlockerLanding } from '../../../../src/lib/orders/blocker-landing.js';
import { _resetPickupInputCachesForTests } from '../../../../src/lib/backlog/pickup-input.js';

function node(issue: string, rank: number): Record<string, unknown> {
  return {
    issue, rank, size: 'S', importance: 'high', score: 50, condition: 'ok',
    dependsOn: [], why: `rank ${rank}`, gate: 'auto', planning: 'auto',
  };
}

function writeSequenceDoc(root: string, doc: Record<string, unknown>): void {
  const dir = join(root, '.pan', 'backlog');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'sequence.md'),
    `# Backlog sequence\n\n<!-- machine-readable; do not hand-edit below this line -->\n\n\`\`\`json\n${JSON.stringify(doc, null, 2)}\n\`\`\`\n`,
    'utf8',
  );
}

function writeSequence(root: string, issues: string[], extra?: { edges?: unknown[]; zones?: unknown[]; nodeZones?: Record<string, unknown[]> }): void {
  writeSequenceDoc(root, {
    version: 2,
    project: 'test',
    generatedAt: '2026-09-20T00:00:00Z',
    model: 'test',
    pass: 'creation',
    openCount: issues.length,
    zones: extra?.zones ?? [],
    nodes: issues.map((issue, i) => ({ ...node(issue, i + 1), zones: extra?.nodeZones?.[issue] ?? [] })),
    edges: extra?.edges ?? [],
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function request(path: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(backlogRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) };
}


function issue(identifier: string, labels: string[]): Record<string, unknown> {
  return { identifier, title: `Title of ${identifier}`, labels: labels.map((name) => ({ name })), state: 'open' };
}

function planned(root: string, ...ids: string[]): void {
  const dir = join(root, '.pan', 'specs');
  mkdirSync(dir, { recursive: true });
  for (const id of ids) writeFileSync(join(dir, `2026-12-01-${id}-x.xbrief.json`), '{}');
}

function writeBook(root: string, items: Array<{ issue: string; lane?: 'A' | 'B'; order: number; prereqs?: string[] }>, laneAConcurrency = 2): void {
  const dir = join(root, '.pan', 'orders');
  mkdirSync(dir, { recursive: true });
  const at = '2026-12-21T00:00:00.000Z';
  const book = {
    id: '2026-12-21-book-1', name: 'Book 1', status: 'running', settings: { laneAConcurrency, posture: 'open' },
    items: items.map((entry) => ({ issue: entry.issue, lane: entry.lane ?? 'A', order: entry.order, prereqs: entry.prereqs ?? [], reVerify: false, addedAt: at, addedBy: 'operator' })),
    createdAt: at, updatedAt: at,
  };
  writeFileSync(join(dir, '2026-12-21-book-1.json'), JSON.stringify(book, null, 2));
}

const zoneCatalog = [{ id: 'z', title: 'Zone Z', paths: ['src/z/**'], source: 'operator' }];
const inZone = [{ zone: 'z', source: 'operator', confidence: 1 }];
const released = ['ready', 'released'];

// No test asks a running dashboard for a landing.
beforeEach(() => { setBlockerLandingSource(async () => new Map()); });
afterEach(() => { setBlockerLandingSource(null); });

describe('GET /api/backlog/blocker-landings (PAN-8314)', () => {
  it.each(['pan-1,nope!', Array.from({ length: 201 }, (_, index) => `PAN-${index}`).join(',')])('refuses a bad list', async (issues) => {
    expect((await request(`/api/backlog/blocker-landings?issues=${issues}`)).status).toBe(400);
  });

  it('has no entry for an issue it does not know', async () => {
    expect(await request('/api/backlog/blocker-landings?issues=')).toEqual({ status: 200, body: { landings: {} } });
  });
});

describe('GET /api/backlog/next (PAN-6395)', () => {
  let projectRoot: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'backlog-next-route-'));
    mocks.agentsDir = mkdtempSync(join(tmpdir(), 'backlog-next-agents-'));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(projectRoot);
    mocks.execFile.mockReset();
    mocks.isFlywheelAutoPickupBacklog.mockReset().mockReturnValue(false);
    mocks.issues = [];
    mocks.maxAgents = 3;
    mocks.projects = [];
    mocks.peekMergeLanding.mockReset().mockReturnValue(null);
    _resetPickupInputCachesForTests();
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    rmSync(projectRoot, { recursive: true, force: true });
    rmSync(mocks.agentsDir, { recursive: true, force: true });
  });

  it('starts a blocker and lists its dependent as waiting with the sentence', async () => {
    writeSequence(projectRoot, ['PAN-2', 'PAN-1'], { edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 }] });
    planned(projectRoot, 'PAN-1', 'PAN-2');
    mocks.issues = [issue('PAN-1', released), issue('PAN-2', released)];

    const { status, body } = await request('/api/backlog/next');

    expect(status).toBe(200);
    expect(body.sequence).toBe('ok');
    expect(body.start.map((entry: { issue: string }) => entry.issue)).toEqual(['PAN-1']);
    expect(body.start[0]).toMatchObject({ source: 'backlog', title: expect.any(String) });
    expect(body.waiting).toEqual([{
      issue: 'PAN-2',
      reason: { kind: 'blocked-by', blockers: ['PAN-1'] },
      sentence: 'Not startable yet: PAN-1 must land first.',
      title: expect.any(String),
    }]);
  });

  it('starts the dependent once a green main has the merge of its blocker (PAN-8314)', async () => {
    writeSequence(projectRoot, ['PAN-1', 'PAN-2'], { edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 }] });
    planned(projectRoot, 'PAN-1', 'PAN-2');
    mkdirSync(join(projectRoot, 'workspaces', 'feature-pan-1'), { recursive: true });
    mkdirSync(join(mocks.agentsDir, 'agent-pan-1'), { recursive: true });
    mocks.issues = [issue('PAN-1', released), issue('PAN-2', released)];
    const next = async (landing: BlockerLanding | null) => {
      setBlockerLandingSource(async () => new Map(landing ? [['PAN-1', landing]] : []));
      const { body } = await request('/api/backlog/next');
      return { start: body.start.map((entry: { issue: string }) => entry.issue), waiting: body.waiting.map((entry: { sentence: string }) => entry.sentence) };
    };

    expect(await next(null)).toEqual({ start: [], waiting: ['Not startable yet: PAN-1 must land first.'] });
    expect(await next({ state: 'main-checking' })).toEqual({ start: [], waiting: ['Not startable yet: PAN-1 is merged and main is being checked.'] });
    expect(await next({ state: 'landed' })).toEqual({ start: ['PAN-2'], waiting: [] });
  });

  it('starts exactly one of two zone-mates', async () => {
    writeSequence(projectRoot, ['PAN-1', 'PAN-2'], { zones: zoneCatalog, nodeZones: { 'PAN-1': inZone, 'PAN-2': inZone } });
    planned(projectRoot, 'PAN-1', 'PAN-2');
    mocks.issues = [issue('PAN-1', released), issue('PAN-2', released)];

    const { body } = await request('/api/backlog/next');

    expect(body.start).toHaveLength(1);
    expect(body.waiting).toHaveLength(1);
    expect(body.waiting[0].reason.kind).toBe('zone-busy');
  });

  it('derives slots from maxAgents minus work in flight, not planning-only workspaces', async () => {
    writeSequence(projectRoot, ['PAN-1']);
    mkdirSync(join(projectRoot, 'workspaces', 'feature-pan-5'), { recursive: true });
    mkdirSync(join(projectRoot, 'workspaces', 'feature-pan-6'), { recursive: true });
    mkdirSync(join(mocks.agentsDir, 'agent-pan-5'), { recursive: true });
    mkdirSync(join(mocks.agentsDir, 'planning-pan-6'), { recursive: true });

    const { body } = await request('/api/backlog/next');

    expect(body.inFlight).toBe(1);
    expect(body.slots).toBe(2);
  });

  it('never lists a parked book item and starts one of two Lane A items when the lane holds one', async () => {
    writeBook(projectRoot, [{ issue: 'PAN-11', order: 1 }, { issue: 'PAN-12', order: 2 }, { issue: 'PAN-13', order: 3 }], 1);
    mocks.issues = [issue('PAN-11', ['parked']), issue('PAN-12', []), issue('PAN-13', [])];

    const { body } = await request('/api/backlog/next');

    expect(body.sequence).toBe('absent');
    expect(body.book).toBe('2026-12-21-book-1');
    expect(body.start.map((entry: { issue: string }) => entry.issue)).toEqual(['PAN-12']);
    expect(body.start[0].source).toBe('book');
    const listed = [...body.start, ...body.waiting].map((entry: { issue: string }) => entry.issue);
    expect(listed).not.toContain('PAN-11');
  });

  it('starts a book item once its open prerequisite has landed (PAN-7353, PAN-8314)', async () => {
    writeSequence(projectRoot, ['PAN-2'], {});
    writeBook(projectRoot, [{ issue: 'PAN-2', order: 1, prereqs: ['PAN-9'] }]);
    planned(projectRoot, 'PAN-2');
    mocks.issues = [issue('PAN-2', released), issue('PAN-9', released)];
    const started = async (): Promise<string[]> => {
      _resetPickupInputCachesForTests();
      const { body } = await request('/api/backlog/next');
      return body.start.map((entry: { issue: string }) => entry.issue);
    };

    expect(await started()).not.toContain('PAN-2');

    // PAN-8314: the merge needs a green main too.
    setBlockerLandingSource(async () => new Map([['PAN-9', { state: 'main-checking' }]]));
    expect(await started()).not.toContain('PAN-2');
    setBlockerLandingSource(async () => new Map([['PAN-9', { state: 'landed' }]]));
    expect(await started()).toContain('PAN-2');
    expect(mocks.peekMergeLanding).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown project', async () => {
    const { status, body } = await request('/api/backlog/next?project=nope');
    expect(status).toBe(404);
    expect(body.error).toContain('nope');
  });

  it('answers 404 for an unknown book', async () => {
    const { status, body } = await request('/api/backlog/next?book=missing');
    expect(status).toBe(404);
    expect(body.error).toContain('missing');
  });
});

describe('GET /api/backlog/issue-state constraint (PAN-6395)', () => {
  let projectRoot: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'backlog-issue-state-route-'));
    mocks.agentsDir = mkdtempSync(join(tmpdir(), 'backlog-issue-state-agents-'));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(projectRoot);
    mocks.issues = [];
    _resetPickupInputCachesForTests();
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    rmSync(projectRoot, { recursive: true, force: true });
    rmSync(mocks.agentsDir, { recursive: true, force: true });
  });

  it('returns the blocked-by constraint and its sentence and keeps every earlier field', async () => {
    writeSequence(projectRoot, ['PAN-2', 'PAN-1'], { edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 }] });
    mocks.issues = [issue('PAN-1', released), issue('PAN-2', released)];

    const { status, body } = await request('/api/backlog/issue-state?issueId=PAN-2');

    expect(status).toBe(200);
    expect(body.constraint).toEqual({ kind: 'blocked-by', blockers: ['PAN-1'] });
    expect(body.constraintSentence).toBe('Not startable yet: PAN-1 must land first.');
    for (const field of ['issueId', 'state', 'gate', 'planning', 'inSequence', 'rank', 'autoPickupBacklog', 'activeBookMember']) {
      expect(body).toHaveProperty(field);
    }
    expect(body.inSequence).toBe(true);
  });

  it('returns no constraint for an issue outside the sequence', async () => {
    writeSequence(projectRoot, ['PAN-1']);

    const { body } = await request('/api/backlog/issue-state?issueId=PAN-77');

    expect(body.constraint).toBeNull();
    expect(body.constraintSentence).toBeNull();
  });
});
