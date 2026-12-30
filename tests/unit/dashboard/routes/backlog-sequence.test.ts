/**
 * GET /api/backlog/sequence (PAN-3969).
 *
 * The route used to derive the full FR-6 state for every sequence node —
 * one serial git spawn per issue without a PR (~800 for an 850-node backlog,
 * 11–21 s per request) — for a `pipelineState` field no frontend code reads.
 * `inPipeline` now comes from the shared classifier's workspace-exists
 * lookup, the same oracle the forecast route uses. These tests pin that
 * contract: the handler never calls `loadIssueStatesForProject`, never spawns
 * git, and reports `inPipeline` true exactly when the workspace directory
 * exists.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  parseSequenceMdCalls: 0,
  loadIssueStatesForProject: vi.fn(),
  execFile: vi.fn(),
  isFlywheelAutoPickupBacklog: vi.fn(() => false),
  labels: {} as Record<string, string[]>,
  issues: [] as Array<Record<string, unknown>>,
  // PAN-1999: the fake registry; empty unless a test registers projects.
  registry: [] as Array<{ key: string; config: Record<string, unknown> }>,
  dashboardKey: null as string | null,
  // PAN-6981: controls resolveProjectFromIssueSync for the unranked-issue tests.
  // Defaults to null for every issue, matching the PAN-1999 default mock with
  // no project registered.
  projectForIssue: ((): string | null => null) as (ref: string) => string | null,
  // PAN-8032: the checkout of a project that `projectForIssue` names.
  pathOfProject: {} as Record<string, string>,
}));

vi.mock('../../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/projects.js')>();
  return {
    ...actual,
    listProjectsSync: () => mocks.registry,
    resolveProjectKeyForCwdAsync: async () => mocks.dashboardKey,
    findProjectByPath: (path: string) =>
      (mocks.registry.find((entry) => path.startsWith(String(entry.config['path'])))?.config ?? null),
    resolveProjectFromIssueSync: (ref: string) => {
      const key = mocks.projectForIssue(ref);
      return key ? { projectKey: key, projectPath: mocks.pathOfProject[key] ?? '' } : null;
    },
  };
});

// Tripwire: the route must not derive per-issue FR-6 state. If the import and
// the call ever come back, this mock intercepts it and the assertions fail.
vi.mock('../../../../src/dashboard/server/services/derived-issue-state.js', () => ({
  loadIssueStatesForProject: mocks.loadIssueStatesForProject,
}));

vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getIssues: () => mocks.issues }),
}));

// PAN-6395: the lookups read labels through a CJS require that vi.mock does
// not intercept, so tests that need labels hand them in here.
vi.mock('../../../../src/lib/backlog/lookups.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/backlog/lookups.js')>();
  return {
    ...actual,
    buildClassifyLookups: (root: string, opts: Parameters<typeof actual.buildClassifyLookups>[1] = {}) =>
      actual.buildClassifyLookups(root, { labels: (id: string) => mocks.labels[id.toUpperCase()] ?? [], issueStates: () => new Map(), ...opts }),
  };
});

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

import { backlogRouteLayer } from '../../../../src/dashboard/server/routes/backlog.js';
import { _resetBacklogProjectForTests } from '../../../../src/dashboard/server/routes/backlog-project.js';

function node(issue: string, rank: number): Record<string, unknown> {
  return {
    issue, rank, size: 'S', importance: 'high', score: 50, condition: 'ok',
    dependsOn: [], why: `rank ${rank}`, gate: 'auto', planning: 'auto',
  };
}

/** A raw dashboard read-model issue, shaped as `getSharedIssueService().getIssues()` returns (PAN-6981). */
function readModelIssue(identifier: string, overrides?: { title?: string; canonicalStatus?: string }): Record<string, unknown> {
  return { identifier, title: overrides?.title ?? `Issue ${identifier}`, canonicalStatus: overrides?.canonicalStatus ?? 'open' };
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

async function requestSequence(path = '/api/backlog/sequence', init?: RequestInit): Promise<{ status: number; body: { nodes: Array<Record<string, unknown>>; autoPickupBacklog?: unknown } }> {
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

describe('GET /api/backlog/sequence', () => {
  let projectRoot: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'backlog-sequence-route-'));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(projectRoot);
    mocks.loadIssueStatesForProject.mockReset();
    mocks.execFile.mockReset();
    mocks.isFlywheelAutoPickupBacklog.mockReset().mockReturnValue(false);
    mocks.labels = {};
    mocks.issues = [];
    mocks.dashboardKey = null;
    mocks.projectForIssue = () => null;
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it('marks inPipeline exactly when the issue workspace exists on disk', async () => {
    writeSequence(projectRoot, ['PAN-1', 'PAN-2', 'PAN-3']);
    mkdirSync(join(projectRoot, 'workspaces', 'feature-pan-2'), { recursive: true });

    const { status, body } = await requestSequence();

    expect(status).toBe(200);
    expect(body.nodes).toHaveLength(3);
    const byIssue = new Map(body.nodes.map((n) => [n['issueId'], n]));
    expect(byIssue.get('PAN-1')?.['inPipeline']).toBe(false);
    expect(byIssue.get('PAN-2')?.['inPipeline']).toBe(true);
    expect(byIssue.get('PAN-3')?.['inPipeline']).toBe(false);
  });

  it('emits ready from the classifier planned state, not a main-only spec scan (PAN-5928)', async () => {
    writeSequence(projectRoot, ['PAN-1', 'PAN-2']);
    mkdirSync(join(projectRoot, 'workspaces', 'feature-pan-1', '.pan', 'specs'), { recursive: true });
    writeFileSync(
      join(projectRoot, 'workspaces', 'feature-pan-1', '.pan', 'specs', '2026-12-03-PAN-1-x.xbrief.json'),
      '{}',
    );

    const { status, body } = await requestSequence();

    expect(status).toBe(200);
    const byIssue = new Map(body.nodes.map((n) => [n['issueId'], n]));
    const pan1 = byIssue.get('PAN-1') as Record<string, unknown>;
    const pan2 = byIssue.get('PAN-2') as Record<string, unknown>;
    expect(pan1['ready']).toBe(true);
    expect((pan1['state'] as Record<string, unknown>)['planned']).toBe(true);
    expect((pan1['state'] as Record<string, unknown>)['ready']).toBe(false);
    expect(pan2['ready']).toBe(false);
    expect((pan2['state'] as Record<string, unknown>)['planned']).toBe(false);
  });

  it('emits no pipelineState field and never derives per-issue state', async () => {
    writeSequence(projectRoot, ['PAN-1', 'PAN-2']);
    scopeIssuesToDashboardProject();
    mocks.issues = [readModelIssue('PAN-1'), readModelIssue('PAN-3'), readModelIssue('PAN-4')];

    const { status, body } = await requestSequence();

    expect(status).toBe(200);
    for (const n of body.nodes) {
      expect(n).not.toHaveProperty('pipelineState');
    }
    expect(mocks.loadIssueStatesForProject).not.toHaveBeenCalled();
    const gitCalls = mocks.execFile.mock.calls.filter((call) => call[0] === 'git');
    expect(gitCalls).toEqual([]);
  });

  /** PAN-6981: scopes every issue whose ref starts with `PAN-` to the dashboard project, mirroring PAN-1999's own project resolution for the unranked-issue tests below. */
  function scopeIssuesToDashboardProject(): void {
    mocks.dashboardKey = 'overdeck';
    mocks.projectForIssue = (ref: string) => (ref.toUpperCase().startsWith('PAN-') ? 'overdeck' : null);
  }

  it('returns open in-scope issues missing from the sequence as unranked (PAN-6981)', async () => {
    writeSequence(projectRoot, ['PAN-1', 'PAN-2', 'PAN-3']);
    scopeIssuesToDashboardProject();
    mocks.issues = [
      readModelIssue('PAN-1'), readModelIssue('PAN-2'), readModelIssue('PAN-3'),
      readModelIssue('PAN-4'), readModelIssue('PAN-5'),
      readModelIssue('PAN-6', { canonicalStatus: 'done' }),
      readModelIssue('MIN-7'),
    ];

    const { status, body } = await requestSequence();

    expect(status).toBe(200);
    expect(body.nodes).toHaveLength(3);
    const unranked = (body as unknown as { unranked: Array<Record<string, unknown>> }).unranked;
    expect(unranked.map((u) => u['issueId'])).toEqual(['PAN-5', 'PAN-4']);
    expect(typeof unranked[0]?.['state']).toBe('object');
    expect((unranked[0]?.['state'] as Record<string, unknown>)['planned']).toBe(false);
  });

  it('returns unranked issues when sequence.md is absent (PAN-6981)', async () => {
    scopeIssuesToDashboardProject();
    mocks.issues = [readModelIssue('PAN-8'), readModelIssue('PAN-9')];

    const { status, body } = await requestSequence();

    expect(status).toBe(200);
    expect(body.nodes).toEqual([]);
    const unranked = (body as unknown as { unranked: Array<Record<string, unknown>> }).unranked;
    expect(unranked.map((u) => u['issueId'])).toEqual(['PAN-9', 'PAN-8']);
  });

  it('orders unranked Rally issues by issue number, newest first (rally-issue-number-order.ac1)', async () => {
    mocks.dashboardKey = 'overdeck';
    mocks.projectForIssue = () => 'overdeck';
    mocks.issues = [readModelIssue('F10'), readModelIssue('F20')];

    const { body } = await requestSequence();

    const unranked = (body as unknown as { unranked: Array<Record<string, unknown>> }).unranked;
    expect(unranked.map((u) => u['issueId'])).toEqual(['F20', 'F10']);
  });

  it('classifies an unranked issue from its labels (PAN-6981)', async () => {
    writeSequence(projectRoot, ['PAN-1']);
    scopeIssuesToDashboardProject();
    mocks.issues = [readModelIssue('PAN-1'), readModelIssue('PAN-4')];
    mocks.labels = { 'PAN-4': ['ready'] };

    const { body } = await requestSequence();

    const unranked = (body as unknown as { unranked: Array<Record<string, unknown>> }).unranked;
    expect((unranked[0]?.['state'] as Record<string, unknown>)['ready']).toBe(true);
  });

  it('returns autoPickupBacklog', async () => {
    writeSequence(projectRoot, ['PAN-1']);
    mocks.isFlywheelAutoPickupBacklog.mockReturnValue(true);
    expect((await requestSequence()).body.autoPickupBacklog).toBe(true);

    mocks.isFlywheelAutoPickupBacklog.mockReturnValue(false);
    expect((await requestSequence()).body.autoPickupBacklog).toBe(false);

    // With no sequence.md the empty response carries the field too.
    rmSync(join(projectRoot, '.pan'), { recursive: true, force: true });
    mocks.isFlywheelAutoPickupBacklog.mockReturnValue(true);
    const empty = await requestSequence();
    expect(empty.body.nodes).toEqual([]);
    expect(empty.body.autoPickupBacklog).toBe(true);
  });

  it('parses an unchanged sequence.md once and rereads a rewritten one (PAN-6440)', async () => {
    writeSequence(projectRoot, ['PAN-1']);
    mocks.parseSequenceMdCalls = 0;
    expect((await requestSequence()).body.nodes.map((n) => n['issueId'])).toEqual(['PAN-1']);
    expect((await requestSequence()).body.nodes.map((n) => n['issueId'])).toEqual(['PAN-1']);
    expect(mocks.parseSequenceMdCalls).toBe(1);

    writeSequence(projectRoot, ['PAN-1', 'PAN-22']);
    expect((await requestSequence()).body.nodes.map((n) => n['issueId'])).toEqual(['PAN-1', 'PAN-22']);
  });

  it('shows an invalid sequence.md as empty on /sequence and as an error on /forecast (PAN-6440)', async () => {
    mkdirSync(join(projectRoot, '.pan', 'backlog'), { recursive: true });
    writeFileSync(join(projectRoot, '.pan', 'backlog', 'sequence.md'), '# not a sequence\n', 'utf8');

    const sequence = await requestSequence();
    expect(sequence.status).toBe(200);
    expect(sequence.body.nodes).toEqual([]);

    const forecast = await requestSequence('/api/backlog/forecast');
    expect(forecast.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(forecast.body)).toContain('parse error');
  });

  it('returns each edge with source, confidence and dismissed (sequence-route-payload.ac1)', async () => {
    writeSequence(projectRoot, ['PAN-1', 'PAN-2'], {
      edges: [
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true },
        { from: 'PAN-2', to: 'PAN-1', type: 'unblocks', source: 'ai-inferred', confidence: 0.8 },
      ],
    });

    const { status, body } = await requestSequence();
    expect(status).toBe(200);
    const edges = (body as unknown as { edges: Array<Record<string, unknown>> }).edges;
    expect(edges).toContainEqual({ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true });
    expect(edges).toContainEqual({ from: 'PAN-2', to: 'PAN-1', type: 'unblocks', source: 'ai-inferred', confidence: 0.8 });
  });

  it('returns the zone catalog and each node\'s stored zones (sequence-route-payload.ac2)', async () => {
    writeSequence(projectRoot, ['PAN-1'], {
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'operator' }],
    });
    // Overwrite with a node that carries a stored zone entry (writeSequence always emits zones: []).
    writeSequenceDoc(projectRoot, {
      version: 2,
      project: 'test',
      generatedAt: '2026-09-20T00:00:00Z',
      model: 'test',
      pass: 'creation',
      openCount: 1,
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'operator' }],
      nodes: [{ ...node('PAN-1', 1), zones: [{ zone: 'dashboard-server', source: 'operator', confidence: 1 }] }],
      edges: [],
    });

    const { status, body } = await requestSequence();
    expect(status).toBe(200);
    const typedBody = body as unknown as { zones: unknown[]; nodes: Array<Record<string, unknown>> };
    expect(typedBody.zones).toEqual([{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'operator' }]);
    const pan1 = typedBody.nodes.find((n) => n['issueId'] === 'PAN-1');
    expect(pan1?.['zones']).toEqual([{ zone: 'dashboard-server', source: 'operator', confidence: 1 }]);
  });

  it('returns nodes, edges and zones as empty arrays when sequence.md is absent (sequence-route-payload.ac3)', async () => {
    const { status, body } = await requestSequence();
    expect(status).toBe(200);
    const typedBody = body as unknown as { nodes: unknown[]; edges: unknown[]; zones: unknown[] };
    expect(typedBody.nodes).toEqual([]);
    expect(typedBody.edges).toEqual([]);
    expect(typedBody.zones).toEqual([]);
  });

  it('still returns the stored zone catalog when the sequence has zones but zero nodes (review finding)', async () => {
    writeSequenceDoc(projectRoot, {
      version: 2,
      project: 'test',
      generatedAt: '2026-09-20T00:00:00Z',
      model: 'test',
      pass: 'creation',
      openCount: 0,
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'operator' }],
      nodes: [],
      edges: [],
    });

    const { status, body } = await requestSequence();
    expect(status).toBe(200);
    const typedBody = body as unknown as { nodes: unknown[]; zones: unknown[] };
    expect(typedBody.nodes).toEqual([]);
    expect(typedBody.zones).toEqual([{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'operator' }]);
  });

  describe('for one issue, and the choices of a project (PAN-8032, focused-read.ac2)', () => {
    let otherRoot: string;

    beforeEach(() => {
      otherRoot = mkdtempSync(join(tmpdir(), 'backlog-sequence-other-'));
      mocks.dashboardKey = 'overdeck';
      mocks.registry = [{ key: 'myn', config: { name: 'Mind Your Now', path: otherRoot } }];
      mocks.pathOfProject = { myn: otherRoot };
      mocks.projectForIssue = (ref) => (ref.toUpperCase().startsWith('MIN-') ? 'myn' : null);
      writeSequence(projectRoot, ['PAN-1', 'PAN-2']);
      writeSequence(otherRoot, ['MIN-1', 'MIN-2', 'MIN-3'], { edges: [{ from: 'MIN-1', to: 'MIN-2', type: 'unblocks', source: 'operator', confidence: 1 }] });
      mocks.issues = [readModelIssue('MIN-1', { title: 'First' }), readModelIssue('MIN-2', { title: 'Second' })];
    });

    afterEach(() => {
      mocks.registry = [];
      mocks.pathOfProject = {};
      rmSync(otherRoot, { recursive: true, force: true });
    });

    it("cuts the sequence of the issue's own project", async () => {
      const { status, body } = await requestSequence('/api/backlog/sequence?issue=min-2');
      expect(status).toBe(200);
      expect(body).toMatchObject({ project: 'myn', unranked: [] });
      expect(body.nodes.map((n) => [n['issueId'], n['title'], n['blockers']])).toEqual([['MIN-1', 'First', []], ['MIN-2', 'Second', ['MIN-1']]]);
    });

    it('gives empty lists for an issue that is not ranked and not open', async () => {
      const { status, body } = await requestSequence('/api/backlog/sequence?issue=MIN-99');
      expect(status).toBe(200);
      expect(body).toMatchObject({ project: 'myn', nodes: [], edges: [], unranked: [] });
    });

    it('returns only the ID and the title of each ranked issue as choices', async () => {
      const { status, body } = await requestSequence('/api/backlog/sequence?project=myn&choices=1');
      expect(status).toBe(200);
      expect(body).toEqual({ choices: [{ issueId: 'MIN-1', title: 'First' }, { issueId: 'MIN-2', title: 'Second' }, { issueId: 'MIN-3', title: '' }] });
      expect((await requestSequence('/api/backlog/sequence?project=nope&choices=1')).status).toBe(404);
    });
  });

  it('still refuses a gate change when sequence.md is missing (PAN-6440)', async () => {
    const result = await requestSequence('/api/backlog/sequence/gate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ issueId: 'PAN-1', gate: 'auto' }),
    }).catch((error: unknown) => ({ status: 500, body: { error: String(error) } }));
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(result.body)).toContain('sequence.md not found');
  });
});

describe('pickup verdicts on the sequence and forecast routes (PAN-6395)', () => {
  let projectRoot: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;
  const zones = [{ id: 'z', title: 'Zone Z', paths: ['src/z/**'], source: 'operator' }];

  function planned(ids: string[], scope?: string[]): void {
    const dir = join(projectRoot, '.pan', 'specs');
    mkdirSync(dir, { recursive: true });
    const body = scope ? JSON.stringify({ plan: { items: [{ id: 'i1', status: 'pending', metadata: { files_scope: scope } }] } }) : '{}';
    for (const id of ids) writeFileSync(join(dir, `2026-12-01-${id}-x.xbrief.json`), body);
  }

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'backlog-verdict-route-'));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(projectRoot);
    mocks.execFile.mockReset();
    mocks.isFlywheelAutoPickupBacklog.mockReset().mockReturnValue(false);
    mocks.labels = {};
    mocks.issues = [];
    mocks.dashboardKey = null;
    mocks.projectForIssue = () => null;
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it('reports a plan-scope zone as effective', async () => {
    writeSequence(projectRoot, ['PAN-1'], { zones });
    planned(['PAN-1'], ['src/z/a.ts']);

    const { body } = await requestSequence();

    expect(body.nodes[0]?.['effectiveZones']).toEqual([{ zone: 'z', source: 'plan' }]);
    expect(body.nodes[0]?.['suggestedZones']).toEqual([]);
  });

  it('gives a blocked pickable node a waiting verdict, writes nothing and spawns no git', async () => {
    writeSequence(projectRoot, ['PAN-2', 'PAN-1'], { edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 }] });
    planned(['PAN-1', 'PAN-2']);
    mocks.labels = { 'PAN-1': ['ready', 'released'], 'PAN-2': ['ready', 'released'] };
    const path = join(projectRoot, '.pan', 'backlog', 'sequence.md');
    const before = readFileSync(path);

    const { body } = await requestSequence();

    const byIssue = new Map(body.nodes.map((n) => [n['issueId'], n]));
    expect(byIssue.get('PAN-2')?.['verdict']).toEqual({ kind: 'waiting', reason: { kind: 'blocked-by', blockers: ['PAN-1'] } });
    expect(byIssue.get('PAN-1')?.['verdict']).toEqual({ kind: 'startable' });
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(mocks.execFile.mock.calls.filter((call) => call[0] === 'git')).toEqual([]);
  });

  it('puts two pickable zone-mates in different forecast waves', async () => {
    const inZone = [{ zone: 'z', source: 'operator', confidence: 1 }];
    writeSequence(projectRoot, ['PAN-1', 'PAN-2'], { zones, nodeZones: { 'PAN-1': inZone, 'PAN-2': inZone } });
    planned(['PAN-1', 'PAN-2']);
    mocks.labels = { 'PAN-1': ['ready', 'released'], 'PAN-2': ['ready', 'released'] };

    const { status, body } = await requestSequence('/api/backlog/forecast?n=5');

    expect(status).toBe(200);
    const waves = (body as unknown as { waves: Array<Array<{ issue: string }>> }).waves;
    expect(waves.map((wave) => wave.map((entry) => entry.issue))).toEqual([['PAN-1'], ['PAN-2']]);
  });
});

describe('a project per request (PAN-1999)', () => {
  let dashboardRoot: string;
  let mynRoot: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dashboardRoot = mkdtempSync(join(tmpdir(), 'backlog-od-'));
    mynRoot = mkdtempSync(join(tmpdir(), 'backlog-myn-'));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(dashboardRoot);
    mocks.registry = [
      { key: 'overdeck', config: { name: 'Overdeck', path: dashboardRoot } },
      {
        key: 'mind-your-now',
        config: { name: 'Mind Your Now', path: mynRoot, pan_records: { repo: 'infra' }, workspace: { repos: [{ name: 'infra', path: 'infra' }] } },
      },
    ];
    mocks.dashboardKey = 'overdeck';
    mocks.labels = {};
    _resetBacklogProjectForTests();
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    mocks.registry = [];
    mocks.dashboardKey = null;
    _resetBacklogProjectForTests();
    rmSync(dashboardRoot, { recursive: true, force: true });
    rmSync(mynRoot, { recursive: true, force: true });
  });

  it('reads the named project\'s plan-home sequence and names the project', async () => {
    writeSequence(dashboardRoot, ['PAN-1']);
    writeSequence(join(mynRoot, 'infra'), ['MIN-2', 'MIN-3']);

    const { status, body } = await requestSequence('/api/backlog/sequence?project=mind-your-now');

    expect(status).toBe(200);
    expect(body.nodes.map((n) => n['issueId'])).toEqual(['MIN-2', 'MIN-3']);
    expect((body as { project?: unknown }).project).toBe('mind-your-now');
  });

  it('answers 404 for an unknown project key', async () => {
    const { status, body } = await requestSequence('/api/backlog/sequence?project=nope');
    expect(status).toBe(404);
    expect(JSON.stringify(body)).toContain('nope');
  });

  it('reads the dashboard project with no key', async () => {
    writeSequence(dashboardRoot, ['PAN-1']);
    writeSequence(join(mynRoot, 'infra'), ['MIN-2']);

    const { status, body } = await requestSequence('/api/backlog/sequence');

    expect(status).toBe(200);
    expect(body.nodes.map((n) => n['issueId'])).toEqual(['PAN-1']);
    expect((body as { project?: unknown }).project).toBe('overdeck');
  });

  it('builds the forecast from the named project', async () => {
    writeSequence(join(mynRoot, 'infra'), ['MIN-2']);
    const { status } = await requestSequence('/api/backlog/forecast?n=5&project=mind-your-now');
    expect(status).toBe(200);
    expect((await requestSequence('/api/backlog/forecast?project=nope')).status).toBe(404);
  });
});
