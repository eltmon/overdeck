/**
 * POST /api/backlog/sequence/dependency (PAN-6394 dependency-route), plus
 * FR-32 proof that gate/planning/dependency edits now serialize through one
 * queue (editSequence) instead of racing each other's read-modify-write.
 *
 * Modeled on backlog-sequence.test.ts: same mocks, a temporary project root,
 * and a `process.cwd` spy so the route reads/writes a real sequence.md.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rejectUnsafeDashboardMutationRequest: vi.fn(() => null as unknown),
}));

vi.mock('../../../../src/dashboard/server/services/derived-issue-state.js', () => ({
  loadIssueStatesForProject: vi.fn(),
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
  applyIssueParkedLabel: vi.fn(), removeIssueParkedLabel: vi.fn(),
  applyIssueBlocksMainLabel: vi.fn(), removeIssueBlocksMainLabel: vi.fn(),
  applyIssueReleasedLabel: vi.fn(), removeIssueReleasedLabel: vi.fn(),
  applyIssueObjectionLabel: vi.fn(), removeIssueObjectionLabel: vi.fn(),
}));
vi.mock('../../../../src/lib/overdeck/control-settings.js', () => ({
  isFlywheelAutoPickupBacklog: () => false,
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: vi.fn(),
}));
vi.mock('../../../../src/dashboard/server/routes/dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/dashboard/server/routes/dashboard-auth.js')>()),
  rejectUnsafeDashboardMutationRequest: (...args: unknown[]) => mocks.rejectUnsafeDashboardMutationRequest(...args),
}));

import { backlogRouteLayer } from '../../../../src/dashboard/server/routes/backlog.js';
import { parseSequenceMd } from '../../../../src/lib/backlog/sequence-io.js';
import { jsonResponse } from '../../../../src/dashboard/server/http-helpers.js';

function node(issue: string, rank: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    issue, rank, size: 'S', importance: 'high', score: 50, condition: 'ok',
    dependsOn: [], zones: [], why: `rank ${rank}`, gate: 'auto', planning: 'auto',
    ...over,
  };
}

function writeSequence(root: string, nodes: unknown[], edges: unknown[] = [], zones: unknown[] = []): void {
  const dir = join(root, '.pan', 'backlog');
  mkdirSync(dir, { recursive: true });
  const doc = {
    version: 2, project: 'test', generatedAt: '2026-09-20T00:00:00Z', model: 'test', pass: 'creation',
    openCount: nodes.length, zones, nodes, edges,
  };
  writeFileSync(
    join(dir, 'sequence.md'),
    `# Backlog sequence\n\n<!-- machine-readable; do not hand-edit below this line -->\n\n\`\`\`json\n${JSON.stringify(doc, null, 2)}\n\`\`\`\n`,
    'utf8',
  );
}

function readSequence(root: string) {
  const md = readFileSync(join(root, '.pan', 'backlog', 'sequence.md'), 'utf8');
  const result = parseSequenceMd(md);
  if (!result.ok) throw new Error(result.error);
  return result.doc;
}

async function postJson(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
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

describe('POST /api/backlog/sequence/dependency', () => {
  let projectRoot: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'backlog-corrections-'));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(projectRoot);
    mocks.rejectUnsafeDashboardMutationRequest.mockReset().mockReturnValue(null);
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    rmSync(projectRoot, { recursive: true, force: true });
  });

  describe('action: dismiss (dependency-route.ac1)', () => {
    it('dismisses an ai-inferred edge; a following sequencer write that resubmits it stores only the dismissed operator edge', async () => {
      writeSequence(projectRoot, [node('PAN-1', 1), node('PAN-2', 2)], [
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'ai-inferred', confidence: 0.8 },
      ]);

      const { status, body } = await postJson('/api/backlog/sequence/dependency', { from: 'PAN-1', to: 'PAN-2', action: 'dismiss' });
      expect(status).toBe(200);
      expect(body['status']).toBe('ok');

      const afterDismiss = readSequence(projectRoot);
      expect(afterDismiss.edges).toEqual([{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true }]);

      // A sequencer pass resubmits the same ai-inferred edge, unaware of the dismissal.
      const { writeSequenceMd } = await import('../../../../src/lib/backlog/sequence-io.js');
      writeSequenceMd(projectRoot, {
        ...afterDismiss,
        generatedAt: '2026-09-21T00:00:00Z',
        edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'ai-inferred', confidence: 0.8 }],
      });

      const afterResequence = readSequence(projectRoot);
      expect(afterResequence.edges).toEqual([{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true }]);
      expect(afterResequence.nodes.find((n) => n.issue === 'PAN-2')?.dependsOn).toEqual([]);
    });
  });

  describe('action: add (dependency-route.ac2)', () => {
    it('returns 404 for an issue that is not a node', async () => {
      writeSequence(projectRoot, [node('PAN-1', 1)]);
      const { status, body } = await postJson('/api/backlog/sequence/dependency', { from: 'PAN-1', to: 'PAN-9', action: 'add' });
      expect(status).toBe(404);
      expect(body['error']).toContain('PAN-9');
    });

    it('returns 400 for equal ids', async () => {
      writeSequence(projectRoot, [node('PAN-1', 1)]);
      const { status } = await postJson('/api/backlog/sequence/dependency', { from: 'PAN-1', to: 'PAN-1', action: 'add' });
      expect(status).toBe(400);
    });

    it('returns 400 for an epic and its own member', async () => {
      writeSequence(
        projectRoot,
        [node('PAN-1', 1, { isEpic: true }), node('PAN-2', 2)],
        [{ from: 'PAN-1', to: 'PAN-2', type: 'contains', source: 'github-ref', confidence: 1 }],
      );
      const { status } = await postJson('/api/backlog/sequence/dependency', { from: 'PAN-1', to: 'PAN-2', action: 'add' });
      expect(status).toBe(400);
    });

    it('returns 409 with the cycle text when the edge closes a cycle', async () => {
      writeSequence(
        projectRoot,
        [node('PAN-1', 1), node('PAN-2', 2)],
        [{ from: 'PAN-2', to: 'PAN-1', type: 'unblocks', source: 'github-ref', confidence: 1 }],
      );
      const { status, body } = await postJson('/api/backlog/sequence/dependency', { from: 'PAN-1', to: 'PAN-2', action: 'add' });
      expect(status).toBe(409);
      expect(body['error']).toContain('dependency cycle: PAN-1 \u2192 PAN-2 \u2192 PAN-1');
      expect(body['error']).toContain('Dismiss one of these dependencies first.');
    });
  });

  describe('action: remove (dependency-route.ac3)', () => {
    it('deletes an existing operator edge', async () => {
      writeSequence(
        projectRoot,
        [node('PAN-1', 1), node('PAN-2', 2)],
        [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 }],
      );
      const { status } = await postJson('/api/backlog/sequence/dependency', { from: 'PAN-1', to: 'PAN-2', action: 'remove' });
      expect(status).toBe(200);
      expect(readSequence(projectRoot).edges).toEqual([]);
    });

    it('returns 404 with a hint to use dismiss when the pair has only a sequencer edge', async () => {
      writeSequence(
        projectRoot,
        [node('PAN-1', 1), node('PAN-2', 2)],
        [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'ai-inferred', confidence: 0.8 }],
      );
      const { status, body } = await postJson('/api/backlog/sequence/dependency', { from: 'PAN-1', to: 'PAN-2', action: 'remove' });
      expect(status).toBe(404);
      expect(body['error']).toContain('Use dismiss');
    });
  });

  describe('operator edits serialize through one queue (dependency-route.ac4, FR-32)', () => {
    it('a concurrent gate edit and dependency edit both land in sequence.md', async () => {
      writeSequence(projectRoot, [node('PAN-1', 1), node('PAN-2', 2)]);

      const [gateResult, depResult] = await Promise.all([
        postJson('/api/backlog/sequence/gate', { issueId: 'PAN-1', gate: 'vetoed' }),
        postJson('/api/backlog/sequence/dependency', { from: 'PAN-1', to: 'PAN-2', action: 'add' }),
      ]);

      expect(gateResult.status).toBe(200);
      expect(depResult.status).toBe(200);

      const final = readSequence(projectRoot);
      expect(final.nodes.find((n) => n.issue === 'PAN-1')?.gate).toBe('blocked');
      expect(final.edges).toContainEqual({ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 });
    });
  });

  describe('an unsafe request is refused before any edit (dependency-route.ac5)', () => {
    it('returns the auth response and leaves sequence.md byte-for-byte unchanged', async () => {
      writeSequence(projectRoot, [node('PAN-1', 1), node('PAN-2', 2)]);
      const before = readFileSync(join(projectRoot, '.pan', 'backlog', 'sequence.md'), 'utf8');

      mocks.rejectUnsafeDashboardMutationRequest.mockReturnValue(
        jsonResponse({ error: 'refused' }, { status: 403 }),
      );

      const { status, body } = await postJson('/api/backlog/sequence/dependency', { from: 'PAN-1', to: 'PAN-2', action: 'add' });
      expect(status).toBe(403);
      expect(body['error']).toBe('refused');

      const after = readFileSync(join(projectRoot, '.pan', 'backlog', 'sequence.md'), 'utf8');
      expect(after).toBe(before);
    });
  });
});

describe('POST /api/backlog/sequence/zone-membership', () => {
  let projectRoot: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'backlog-corrections-zones-'));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(projectRoot);
    mocks.rejectUnsafeDashboardMutationRequest.mockReset().mockReturnValue(null);
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    rmSync(projectRoot, { recursive: true, force: true });
  });

  describe('action: add / exclude (zone-membership-route.ac1)', () => {
    it('add stores an operator entry at confidence 1', async () => {
      writeSequence(projectRoot, [node('PAN-1', 1)], [], [
        { id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'ai-inferred' },
      ]);
      const { status } = await postJson('/api/backlog/sequence/zone-membership', { issueId: 'PAN-1', zone: 'dashboard-server', action: 'add' });
      expect(status).toBe(200);
      expect(readSequence(projectRoot).nodes[0]?.zones).toEqual([{ zone: 'dashboard-server', source: 'operator', confidence: 1 }]);
    });

    it('exclude stores an operator entry with excluded: true', async () => {
      writeSequence(projectRoot, [node('PAN-1', 1)], [], [
        { id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'ai-inferred' },
      ]);
      const { status } = await postJson('/api/backlog/sequence/zone-membership', { issueId: 'PAN-1', zone: 'dashboard-server', action: 'exclude' });
      expect(status).toBe(200);
      expect(readSequence(projectRoot).nodes[0]?.zones).toEqual([{ zone: 'dashboard-server', source: 'operator', confidence: 1, excluded: true }]);
    });
  });

  describe('action: clear (zone-membership-route.ac2)', () => {
    it('deletes the operator entry and preserves the ai-inferred entry for the same zone', async () => {
      writeSequence(
        projectRoot,
        [node('PAN-1', 1, {
          zones: [
            { zone: 'dashboard-server', source: 'operator', confidence: 1 },
            { zone: 'dashboard-server', source: 'ai-inferred', confidence: 0.8 },
          ],
        })],
        [],
        [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'ai-inferred' }],
      );
      const { status } = await postJson('/api/backlog/sequence/zone-membership', { issueId: 'PAN-1', zone: 'dashboard-server', action: 'clear' });
      expect(status).toBe(200);
      expect(readSequence(projectRoot).nodes[0]?.zones).toEqual([{ zone: 'dashboard-server', source: 'ai-inferred', confidence: 0.8 }]);
    });
  });

  describe('not-found and invalid cases (zone-membership-route.ac3)', () => {
    it('returns 404 for an unknown issue', async () => {
      writeSequence(projectRoot, [node('PAN-1', 1)], [], [
        { id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'ai-inferred' },
      ]);
      const { status } = await postJson('/api/backlog/sequence/zone-membership', { issueId: 'PAN-9', zone: 'dashboard-server', action: 'add' });
      expect(status).toBe(404);
    });

    it('returns 404 for an unknown zone', async () => {
      writeSequence(projectRoot, [node('PAN-1', 1)]);
      const { status } = await postJson('/api/backlog/sequence/zone-membership', { issueId: 'PAN-1', zone: 'ghost-zone', action: 'add' });
      expect(status).toBe(404);
    });

    it('returns 400 for an epic', async () => {
      writeSequence(projectRoot, [node('PAN-1', 1, { isEpic: true })], [], [
        { id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'ai-inferred' },
      ]);
      const { status } = await postJson('/api/backlog/sequence/zone-membership', { issueId: 'PAN-1', zone: 'dashboard-server', action: 'add' });
      expect(status).toBe(400);
    });
  });
});

describe('POST /api/backlog/sequence/zones', () => {
  let projectRoot: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'backlog-corrections-catalog-'));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(projectRoot);
    mocks.rejectUnsafeDashboardMutationRequest.mockReset().mockReturnValue(null);
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    rmSync(projectRoot, { recursive: true, force: true });
  });

  describe('action: create (zone-catalog-route.ac1)', () => {
    it('stores an operator zone', async () => {
      writeSequence(projectRoot, [node('PAN-1', 1)]);
      const { status } = await postJson('/api/backlog/sequence/zones', {
        action: 'create', id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'],
      });
      expect(status).toBe(200);
      expect(readSequence(projectRoot).zones).toEqual([{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'operator' }]);
    });

    it('returns 409 when the id already exists', async () => {
      writeSequence(projectRoot, [node('PAN-1', 1)], [], [
        { id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'ai-inferred' },
      ]);
      const { status } = await postJson('/api/backlog/sequence/zones', {
        action: 'create', id: 'dashboard-server', title: 'New title', paths: ['src/**'],
      });
      expect(status).toBe(409);
    });

    it('returns 400 for a non-kebab-case id', async () => {
      writeSequence(projectRoot, [node('PAN-1', 1)]);
      const { status } = await postJson('/api/backlog/sequence/zones', { action: 'create', id: 'Not_Kebab', title: 'Bad', paths: ['src/**'] });
      expect(status).toBe(400);
    });

    it('returns 400 for empty paths', async () => {
      writeSequence(projectRoot, [node('PAN-1', 1)]);
      const { status } = await postJson('/api/backlog/sequence/zones', { action: 'create', id: 'dashboard-server', title: 'Dashboard server', paths: [] });
      expect(status).toBe(400);
    });
  });

  describe('action: update (zone-catalog-route.ac2)', () => {
    it('stores the new title with source operator, and a later sequencer write preserves it', async () => {
      writeSequence(projectRoot, [node('PAN-1', 1)], [], [
        { id: 'dashboard-server', title: 'Old title', paths: ['src/dashboard/server/**'], source: 'ai-inferred' },
      ]);
      const { status } = await postJson('/api/backlog/sequence/zones', { action: 'update', id: 'dashboard-server', title: 'New title' });
      expect(status).toBe(200);
      expect(readSequence(projectRoot).zones).toEqual([{ id: 'dashboard-server', title: 'New title', paths: ['src/dashboard/server/**'], source: 'operator' }]);

      // A sequencer pass resubmits the zone as ai-inferred, unaware of the rename.
      const { writeSequenceMd } = await import('../../../../src/lib/backlog/sequence-io.js');
      const current = readSequence(projectRoot);
      writeSequenceMd(projectRoot, {
        ...current,
        generatedAt: '2026-09-21T00:00:00Z',
        zones: [{ id: 'dashboard-server', title: 'Old title', paths: ['src/dashboard/server/**'], source: 'ai-inferred' }],
      });
      expect(readSequence(projectRoot).zones).toEqual([{ id: 'dashboard-server', title: 'New title', paths: ['src/dashboard/server/**'], source: 'operator' }]);
    });

    it('stores the new paths with source operator', async () => {
      writeSequence(projectRoot, [node('PAN-1', 1)], [], [
        { id: 'dashboard-server', title: 'Dashboard server', paths: ['src/old/**'], source: 'ai-inferred' },
      ]);
      const { status } = await postJson('/api/backlog/sequence/zones', { action: 'update', id: 'dashboard-server', paths: ['src/new/**'] });
      expect(status).toBe(200);
      expect(readSequence(projectRoot).zones).toEqual([{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/new/**'], source: 'operator' }]);
    });
  });

  describe('action: delete (zone-catalog-route.ac3)', () => {
    it('removes the zone, and a re-read shows no node with an entry for it', async () => {
      writeSequence(
        projectRoot,
        [node('PAN-1', 1, { zones: [{ zone: 'dashboard-server', source: 'operator', confidence: 1 }] })],
        [],
        [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'operator' }],
      );
      const { status } = await postJson('/api/backlog/sequence/zones', { action: 'delete', id: 'dashboard-server' });
      expect(status).toBe(200);

      const after = readSequence(projectRoot);
      expect(after.zones).toEqual([]);
      expect(after.nodes.find((n) => n.issue === 'PAN-1')?.zones).toEqual([]);
    });
  });
});

describe('gate and planning routes surface a pre-existing cycle as 409, not a generic 500 (review finding)', () => {
  let projectRoot: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'backlog-corrections-gate-cycle-'));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(projectRoot);
    mocks.rejectUnsafeDashboardMutationRequest.mockReset().mockReturnValue(null);
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    rmSync(projectRoot, { recursive: true, force: true });
  });

  function writeFileWithCycle() {
    // PAN-1 <-> PAN-2 is a real cycle between two live nodes — neither gate
    // nor planning touches edges, so it is entirely unrelated to the edit
    // that follows.
    writeSequence(
      projectRoot,
      [node('PAN-1', 1), node('PAN-2', 2), node('PAN-3', 3)],
      [
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 },
        { from: 'PAN-2', to: 'PAN-1', type: 'unblocks', source: 'operator', confidence: 1 },
      ],
    );
  }

  it('a gate edit on an issue unrelated to the cycle returns 409 with a dismiss hint', async () => {
    writeFileWithCycle();
    const { status, body } = await postJson('/api/backlog/sequence/gate', { issueId: 'PAN-3', gate: 'vetoed' });
    expect(status).toBe(409);
    expect(body['error']).toContain('dependency cycle: PAN-1 \u2192 PAN-2 \u2192 PAN-1');
    expect(body['error']).toContain('Dismiss one of these dependencies first.');
  });

  it('a planning edit on an issue unrelated to the cycle returns 409 with a dismiss hint', async () => {
    writeFileWithCycle();
    const { status, body } = await postJson('/api/backlog/sequence/planning', { issueId: 'PAN-3', planning: 'skip' });
    expect(status).toBe(409);
    expect(body['error']).toContain('dependency cycle: PAN-1 \u2192 PAN-2 \u2192 PAN-1');
  });
});
