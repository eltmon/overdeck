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
  // PAN-1999: the fake registry. Issue prefixes map to these roots; an empty
  // map keeps every edit on process.cwd(), never the real registry.
  roots: {} as Record<string, string>,
  // PAN-8053: the vetoed label of the turn and the cached row of the issue.
  applyVetoed: vi.fn(),
  removeVetoed: vi.fn(),
  getTrackerIssue: vi.fn(),
  patchIssue: vi.fn(),
}));

vi.mock('../../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/projects.js')>();
  const keyFor: Record<string, string> = { PAN: 'overdeck', MIN: 'mind-your-now' };
  return {
    ...actual,
    findProjectByPath: () => null,
    resolveProjectKeyForCwdAsync: async () => null,
    listProjectsSync: () => Object.entries(mocks.roots).map(([key, path]) => ({ key, config: { name: key, path } })),
    resolveProjectFromIssueSync: (id: string) => {
      const key = keyFor[id.split('-')[0]!.toUpperCase()];
      const path = key ? mocks.roots[key] : undefined;
      return key && path ? { projectKey: key, projectName: key, projectPath: path } : null;
    },
  };
});

vi.mock('../../../../src/dashboard/server/services/derived-issue-state.js', () => ({
  loadIssueStatesForProject: vi.fn(),
}));
vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getIssues: () => [], getTrackerIssue: mocks.getTrackerIssue, patchIssue: mocks.patchIssue }),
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
  applyIssueVetoedLabel: mocks.applyVetoed, removeIssueVetoedLabel: mocks.removeVetoed,
  VETOED_LABEL: 'vetoed',
  applyIssueReadyLabel: vi.fn(), removeIssueReadyLabel: vi.fn(),
  applyIssueParkedLabel: vi.fn(),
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

describe('operator edits follow the issue\'s own project (PAN-1999)', () => {
  let odRoot: string;
  let mynRoot: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    odRoot = mkdtempSync(join(tmpdir(), 'backlog-edit-od-'));
    mynRoot = mkdtempSync(join(tmpdir(), 'backlog-edit-myn-'));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(odRoot);
    mocks.roots = { overdeck: odRoot, 'mind-your-now': mynRoot };
    mocks.rejectUnsafeDashboardMutationRequest.mockReset().mockReturnValue(null);
    writeSequence(odRoot, [node('PAN-1', 1), node('MIN-2', 2)]);
    writeSequence(mynRoot, [node('MIN-2', 1), node('MIN-3', 2)]);
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    mocks.roots = {};
    rmSync(odRoot, { recursive: true, force: true });
    rmSync(mynRoot, { recursive: true, force: true });
  });

  it('a gate edit for MIN-2 rewrites only the mind-your-now sequence', async () => {
    const odBefore = readFileSync(join(odRoot, '.pan', 'backlog', 'sequence.md'));

    const { status } = await postJson('/api/backlog/sequence/gate', { issueId: 'MIN-2', gate: 'vetoed' });

    expect(status).toBe(200);
    expect(readSequence(mynRoot).nodes.find((n) => n.issue === 'MIN-2')?.gate).toBe('blocked');
    expect(readFileSync(join(odRoot, '.pan', 'backlog', 'sequence.md')).equals(odBefore)).toBe(true);
  });

  it('a planning edit for MIN-3 rewrites the mind-your-now sequence', async () => {
    const { status } = await postJson('/api/backlog/sequence/planning', { issueId: 'MIN-3', planning: 'skip' });
    expect(status).toBe(200);
    expect(readSequence(mynRoot).nodes.find((n) => n.issue === 'MIN-3')?.planning).toBe('skip');
  });

  it('refuses a dependency between two projects with 400', async () => {
    const { status, body } = await postJson('/api/backlog/sequence/dependency', { from: 'PAN-1', to: 'MIN-2', action: 'add' });
    expect(status).toBe(400);
    expect(body['error']).toBe('from and to belong to different projects.');
  });

  it('adds a dependency inside the issues\' own project', async () => {
    const { status } = await postJson('/api/backlog/sequence/dependency', { from: 'MIN-2', to: 'MIN-3', action: 'add' });
    expect(status).toBe(200);
    expect(readSequence(mynRoot).edges).toEqual([expect.objectContaining({ from: 'MIN-2', to: 'MIN-3', source: 'operator' })]);
    expect(readSequence(odRoot).edges).toEqual([]);
  });

  it('a zones create with project mind-your-now stores the zone in that project\'s catalog', async () => {
    const { status } = await postJson('/api/backlog/sequence/zones', {
      action: 'create', id: 'myn-api', title: 'MYN API', paths: ['api/**'], project: 'mind-your-now',
    });
    expect(status).toBe(200);
    expect(readSequence(mynRoot).zones.map((z) => z.id)).toEqual(['myn-api']);
    expect(readSequence(odRoot).zones).toEqual([]);
  });

  it('a zones edit for an unknown project answers 404', async () => {
    const { status } = await postJson('/api/backlog/sequence/zones', {
      action: 'create', id: 'x', title: 'X', paths: ['x/**'], project: 'nope',
    });
    expect(status).toBe(404);
  });

  it('a zone-membership edit for MIN-2 rewrites the mind-your-now sequence', async () => {
    await postJson('/api/backlog/sequence/zones', {
      action: 'create', id: 'myn-api', title: 'MYN API', paths: ['api/**'], project: 'mind-your-now',
    });
    const { status } = await postJson('/api/backlog/sequence/zone-membership', { issueId: 'MIN-2', zone: 'myn-api', action: 'add' });
    expect(status).toBe(200);
    expect(readSequence(mynRoot).nodes.find((n) => n.issue === 'MIN-2')?.zones).toEqual([
      expect.objectContaining({ zone: 'myn-api', source: 'operator' }),
    ]);
  });
});

describe('the turn and its vetoed label (PAN-8053)', () => {
  let projectRoot: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;
  const sequenceBytes = () => readFileSync(join(projectRoot, '.pan', 'backlog', 'sequence.md'), 'utf8');
  const gateOfPan1 = () => readSequence(projectRoot).nodes.find((n) => n.issue === 'PAN-1')?.gate;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'backlog-turn-'));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(projectRoot);
    mocks.rejectUnsafeDashboardMutationRequest.mockReset().mockReturnValue(null);
    mocks.applyVetoed.mockReset().mockResolvedValue(null);
    mocks.removeVetoed.mockReset().mockResolvedValue(null);
    mocks.getTrackerIssue.mockReset().mockReturnValue({ labels: ['Vetoed', 'bug'] });
    mocks.patchIssue.mockReset();
    writeSequence(projectRoot, [node('PAN-1', 1, { gate: 'blocked' })]);
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it.each(['auto', 'promote'])('refuses %s while the label stays, and leaves sequence.md', async (gate) => {
    mocks.removeVetoed.mockResolvedValue('GitHub did not answer');
    const before = sequenceBytes();
    expect(await postJson('/api/backlog/sequence/gate', { issueId: 'PAN-1', gate })).toEqual({
      status: 409, body: { error: 'PAN-1 is still never picked up: GitHub did not answer' },
    });
    expect(sequenceBytes()).toBe(before);
    expect(mocks.patchIssue).not.toHaveBeenCalled();
  });

  it('removes the label, then saves the turn, and keeps that for the next read', async () => {
    mocks.removeVetoed.mockImplementation(async () => {
      expect(gateOfPan1()).toBe('blocked');
      return null;
    });
    expect((await postJson('/api/backlog/sequence/gate', { issueId: 'PAN-1', gate: 'auto' })).status).toBe(200);
    expect(gateOfPan1()).toBe('auto');
    expect(mocks.patchIssue).toHaveBeenCalledExactlyOnceWith('PAN-1', { labels: ['bug'] });
  });

  it('saves "Never" without its label, and says why in a note', async () => {
    writeSequence(projectRoot, [node('PAN-1', 1)]);
    mocks.applyVetoed.mockResolvedValue('Overdeck cannot change labels in its tracker.');
    expect(await postJson('/api/backlog/sequence/gate', { issueId: 'PAN-1', gate: 'vetoed' })).toEqual({
      status: 200,
      body: {
        status: 'ok', issueId: 'PAN-1', gate: 'vetoed',
        note: '"Never" is saved in the backlog sequence, but the label "vetoed" is not on the ticket: Overdeck cannot change labels in its tracker.',
      },
    });
    expect(gateOfPan1()).toBe('blocked');
    expect(mocks.patchIssue).not.toHaveBeenCalled();
  });

  it.each([['auto', 'auto'], ['promote', 'ready']])('saves %s without a note where the issue has no such label', async (gate, saved) => {
    mocks.getTrackerIssue.mockReturnValue({ labels: ['bug'] });
    mocks.removeVetoed.mockResolvedValue('Overdeck cannot change labels in its tracker.');
    expect(await postJson('/api/backlog/sequence/gate', { issueId: 'PAN-1', gate })).toEqual({
      status: 200, body: { status: 'ok', issueId: 'PAN-1', gate },
    });
    expect(gateOfPan1()).toBe(saved);
  });
});
