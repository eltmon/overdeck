/**
 * GET /api/backlog/issue-state (PAN-5928).
 *
 * The route used to classify every issue against `process.cwd()`, so a
 * polyrepo issue (or any issue whose own project differs from the dashboard's
 * cwd) could never see its own workspace's spec. It now resolves the issue's
 * own project root via `resolveProjectFromIssue` and classifies against that
 * root when it exists on disk — falling back to `process.cwd()` otherwise.
 * PAN-1999: `sequence.md` is read from that same project root's plan home,
 * since each project now has its own sequence.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadIssueStatesForProject: vi.fn(),
  execFile: vi.fn(),
  resolveProjectFromIssue: vi.fn(),
  isFlywheelAutoPickupBacklog: vi.fn(() => false),
  activeOrderBookIssues: vi.fn(async () => new Set<string>() as ReadonlySet<string>),
}));

vi.mock('../../../../src/dashboard/server/services/derived-issue-state.js', () => ({
  loadIssueStatesForProject: mocks.loadIssueStatesForProject,
}));

vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getIssues: () => [] }),
}));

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
vi.mock('../../../../src/lib/cloister/flywheel.js', () => ({
  activeOrderBookIssues: (...args: unknown[]) => mocks.activeOrderBookIssues(...(args as [])),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: mocks.execFile,
}));

vi.mock('../../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/projects.js')>();
  return {
    ...actual,
    findProjectByPath: () => null,
    resolveProjectFromIssue: (...args: unknown[]) => mocks.resolveProjectFromIssue(...args),
  };
});

import { backlogRouteLayer } from '../../../../src/dashboard/server/routes/backlog.js';

function writeSequence(root: string, nodes: Array<{ issue: string; rank: number; gate?: string; planning?: string; condition?: string }>): void {
  const dir = join(root, '.pan', 'backlog');
  mkdirSync(dir, { recursive: true });
  const doc = {
    version: 1,
    project: 'test',
    generatedAt: '2026-09-20T00:00:00Z',
    model: 'test',
    pass: 'creation',
    openCount: nodes.length,
    nodes: nodes.map((n) => ({
      issue: n.issue, rank: n.rank, size: 'S', importance: 'high', score: 50, condition: n.condition ?? 'ok',
      dependsOn: [], why: `rank ${n.rank}`, gate: n.gate ?? 'auto', planning: n.planning ?? 'auto',
    })),
    edges: [],
  };
  writeFileSync(
    join(dir, 'sequence.md'),
    `# Backlog sequence\n\n<!-- machine-readable; do not hand-edit below this line -->\n\n\`\`\`json\n${JSON.stringify(doc, null, 2)}\n\`\`\`\n`,
    'utf8',
  );
}

function writeWorkspaceSpec(root: string, issue: string): void {
  const dir = join(root, 'workspaces', `feature-${issue.toLowerCase()}`, '.pan', 'specs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `2026-12-03-${issue}-x.xbrief.json`), '{}');
}

async function requestIssueState(issueId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/backlog/issue-state?issueId=${issueId}`));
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

describe('GET /api/backlog/issue-state', () => {
  let rootA: string;
  let rootB: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    rootA = mkdtempSync(join(tmpdir(), 'backlog-issue-state-rootA-'));
    rootB = mkdtempSync(join(tmpdir(), 'backlog-issue-state-rootB-'));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(rootB);
    mocks.loadIssueStatesForProject.mockReset();
    mocks.execFile.mockReset();
    mocks.resolveProjectFromIssue.mockReset();
    mocks.isFlywheelAutoPickupBacklog.mockReset().mockReturnValue(false);
    mocks.activeOrderBookIssues.mockReset().mockResolvedValue(new Set<string>());
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  });

  it('classifies against the resolved project root when the spec is workspace-only there', async () => {
    mocks.resolveProjectFromIssue.mockReturnValue(
      Effect.succeed({ projectKey: 'min', projectName: 'Mind Your Now', projectPath: rootA }),
    );
    writeWorkspaceSpec(rootA, 'MIN-1');

    const { status, body } = await requestIssueState('MIN-1');

    expect(status).toBe(200);
    const state = body['state'] as Record<string, unknown>;
    expect(state['planned']).toBe(true);
    expect(state['inPipeline']).toBe(true);
  });

  it('falls back to process.cwd() when the resolver yields null', async () => {
    mocks.resolveProjectFromIssue.mockReturnValue(Effect.succeed(null));
    writeWorkspaceSpec(rootB, 'PAN-1');

    const { status, body } = await requestIssueState('PAN-1');

    expect(status).toBe(200);
    expect((body['state'] as Record<string, unknown>)['planned']).toBe(true);
  });

  it('falls back to process.cwd() when the resolved path does not exist on disk', async () => {
    mocks.resolveProjectFromIssue.mockReturnValue(
      Effect.succeed({ projectKey: 'min', projectName: 'Mind Your Now', projectPath: join(rootA, 'does-not-exist') }),
    );
    writeWorkspaceSpec(rootB, 'PAN-2');

    const { status, body } = await requestIssueState('PAN-2');

    expect(status).toBe(200);
    expect((body['state'] as Record<string, unknown>)['planned']).toBe(true);
  });

  it("reads sequence.md from the issue's own project, not the dashboard cwd (PAN-1999)", async () => {
    mocks.resolveProjectFromIssue.mockReturnValue(
      Effect.succeed({ projectKey: 'min', projectName: 'Mind Your Now', projectPath: rootA }),
    );
    writeSequence(rootA, [{ issue: 'MIN-1', rank: 1, gate: 'ready' }]);
    // The dashboard cwd's sequence does not rank MIN-1.
    writeSequence(rootB, [{ issue: 'PAN-1', rank: 1 }]);

    const { status, body } = await requestIssueState('MIN-1');

    expect(status).toBe(200);
    expect(body['inSequence']).toBe(true);
    // The stored node gate is the legacy on-disk vocabulary; the classifier
    // normalizes it to the promote/vetoed/auto set in `state.gate`.
    expect(body['gate']).toBe('ready');
    expect((body['state'] as Record<string, unknown>)['gate']).toBe('promote');
  });

  it("returns the issue's rank when it is in the sequence, and null when it is not", async () => {
    mocks.resolveProjectFromIssue.mockReturnValue(Effect.succeed(null));
    writeSequence(rootB, [{ issue: 'PAN-5', rank: 1 }, { issue: 'PAN-6', rank: 6 }]);

    const ranked = await requestIssueState('PAN-6');
    expect(ranked.status).toBe(200);
    expect(ranked.body['rank']).toBe(6);
    expect(ranked.body['inSequence']).toBe(true);

    const unranked = await requestIssueState('PAN-7');
    expect(unranked.status).toBe(200);
    expect(unranked.body['rank']).toBeNull();
    expect(unranked.body['inSequence']).toBe(false);
  });

  it("returns the sequencer's condition of a ranked issue, and null for one that is not ranked (focused-read.ac3)", async () => {
    mocks.resolveProjectFromIssue.mockReturnValue(Effect.succeed(null));
    writeSequence(rootB, [{ issue: 'PAN-5', rank: 1, condition: 'stale' }]);

    expect((await requestIssueState('PAN-5')).body['condition']).toBe('stale');
    expect((await requestIssueState('PAN-7')).body['condition']).toBeNull();
  });

  it('constraintUnread says that the wait could not be checked: true for an invalid sequence, false for a valid or an absent one (PAN-8078)', async () => {
    mocks.resolveProjectFromIssue.mockReturnValue(Effect.succeed(null));
    expect((await requestIssueState('PAN-5')).body).toMatchObject({ constraint: null, constraintUnread: false });

    writeSequence(rootB, [{ issue: 'PAN-5', rank: 1 }]);
    expect((await requestIssueState('PAN-5')).body).toMatchObject({ constraint: null, constraintUnread: false });

    writeFileSync(join(rootB, '.pan', 'backlog', 'sequence.md'), '# Backlog sequence\n\n```json\n{ broken\n```\n');
    expect((await requestIssueState('PAN-5')).body).toMatchObject({ constraint: null, constraintUnread: true });
  });

  it('returns autoPickupBacklog from the Flywheel setting', async () => {
    mocks.resolveProjectFromIssue.mockReturnValue(Effect.succeed(null));

    mocks.isFlywheelAutoPickupBacklog.mockReturnValue(true);
    expect((await requestIssueState('PAN-8')).body['autoPickupBacklog']).toBe(true);

    mocks.isFlywheelAutoPickupBacklog.mockReturnValue(false);
    expect((await requestIssueState('PAN-8')).body['autoPickupBacklog']).toBe(false);
  });

  it('returns activeBookMember true for an issue in an active order book', async () => {
    mocks.resolveProjectFromIssue.mockReturnValue(
      Effect.succeed({ projectKey: 'min', projectName: 'Mind Your Now', projectPath: rootA }),
    );
    mocks.activeOrderBookIssues.mockResolvedValue(new Set(['MIN-9']));

    const member = await requestIssueState('min-9');
    expect(member.status).toBe(200);
    expect(member.body['activeBookMember']).toBe(true);
    expect(mocks.activeOrderBookIssues).toHaveBeenCalledWith(rootA);

    const other = await requestIssueState('MIN-10');
    expect(other.body['activeBookMember']).toBe(false);
  });

  it('returns activeBookMember false and still responds 200 when the order-book lookup rejects', async () => {
    mocks.resolveProjectFromIssue.mockReturnValue(Effect.succeed(null));
    mocks.activeOrderBookIssues.mockRejectedValue(new Error('plan home unreadable'));

    const { status, body } = await requestIssueState('PAN-11');
    expect(status).toBe(200);
    expect(body['activeBookMember']).toBe(false);
  });
});
