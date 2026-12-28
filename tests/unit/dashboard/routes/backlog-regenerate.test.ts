/**
 * PAN-1999 WI-9: POST /api/backlog/sequence/regenerate and /clear act on one project.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  class EmptyBacklogError extends Error {
    constructor(projectKey: string) {
      super(`Project ${projectKey} has no open issues to rank (0 raw read-model issues).`);
      this.name = 'EmptyBacklogError';
    }
  }
  class TicketsNotReadError extends Error {}
  return {
    EmptyBacklogError,
    TicketsNotReadError,
    spawnSequencerAgent: vi.fn(),
    registry: [] as Array<{ key: string; config: Record<string, unknown> }>,
    dashboardKey: 'overdeck' as string | null,
  };
});

vi.mock('../../../../src/lib/backlog/sequencer-agent.js', () => ({
  LEGACY_SEQUENCER_AGENT_ID: 'sequencer-runner',
  EmptyBacklogError: mocks.EmptyBacklogError,
  TicketsNotReadError: mocks.TicketsNotReadError,
  getSequencerRunStatus: vi.fn(),
  spawnSequencerAgent: mocks.spawnSequencerAgent,
}));
vi.mock('../../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/projects.js')>();
  return {
    ...actual,
    listProjectsSync: () => mocks.registry,
    resolveProjectKeyForCwdAsync: async () => mocks.dashboardKey,
    findProjectByPath: () => null,
  };
});
vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getIssues: () => [{ identifier: 'MIN-2' }] }),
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
vi.mock('../../../../src/dashboard/server/routes/dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/dashboard/server/routes/dashboard-auth.js')>()),
  rejectUnsafeDashboardMutationRequest: () => null,
}));

import { backlogRouteLayer } from '../../../../src/dashboard/server/routes/backlog.js';
import { _resetBacklogProjectForTests } from '../../../../src/dashboard/server/routes/backlog-project.js';

async function post(path: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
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
  const raw = (response.body as { body?: Uint8Array } | null)?.body;
  return { status: response.status, body: raw ? JSON.parse(new TextDecoder().decode(raw)) : {} };
}

function writeSequenceFile(root: string): string {
  const dir = join(root, '.pan', 'backlog');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'sequence.md');
  writeFileSync(path, '# seq\n', 'utf-8');
  return path;
}

describe('POST /api/backlog/sequence/regenerate and /clear per project (PAN-1999)', () => {
  let odRoot: string;
  let mynRoot: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    odRoot = mkdtempSync(join(tmpdir(), 'regen-od-'));
    mynRoot = mkdtempSync(join(tmpdir(), 'regen-myn-'));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(odRoot);
    mocks.registry = [
      { key: 'overdeck', config: { name: 'Overdeck', path: odRoot } },
      { key: 'mind-your-now', config: { name: 'Mind Your Now', path: mynRoot } },
    ];
    mocks.dashboardKey = 'overdeck';
    mocks.spawnSequencerAgent.mockReset().mockResolvedValue({ id: 'sequencer-mind-your-now' });
    _resetBacklogProjectForTests();
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    rmSync(odRoot, { recursive: true, force: true });
    rmSync(mynRoot, { recursive: true, force: true });
  });

  it('starts the named project\'s pass and names the project', async () => {
    const { status, body } = await post('/api/backlog/sequence/regenerate', { pass: 'creation', project: 'mind-your-now' });

    expect(status).toBe(200);
    expect(body).toMatchObject({ status: 'spawned', agentId: 'sequencer-mind-your-now', pass: 'creation', project: 'mind-your-now' });
    expect(mocks.spawnSequencerAgent).toHaveBeenCalledWith('creation', expect.objectContaining({
      projectKey: 'mind-your-now', projectRoot: mynRoot,
    }));
  });

  it('starts the dashboard project\'s pass with no key', async () => {
    await post('/api/backlog/sequence/regenerate', { pass: 'review' });
    expect(mocks.spawnSequencerAgent).toHaveBeenCalledWith('review', expect.objectContaining({ projectKey: 'overdeck', projectRoot: odRoot }));
  });

  it('answers 409 sequencer_already_running when the project\'s pass runs', async () => {
    mocks.spawnSequencerAgent.mockRejectedValueOnce(new Error('Sequencer sequencer-mind-your-now is already running.'));

    const { status, body } = await post('/api/backlog/sequence/regenerate', { project: 'mind-your-now' });

    expect(status).toBe(409);
    expect(body['code']).toBe('sequencer_already_running');
    expect(String(body['error'])).toContain('sequencer-mind-your-now');
  });

  it('answers 422 empty_backlog for a project with no open issues', async () => {
    mocks.spawnSequencerAgent.mockRejectedValueOnce(new mocks.EmptyBacklogError('mind-your-now'));

    const { status, body } = await post('/api/backlog/sequence/regenerate', { project: 'mind-your-now' });

    expect(status).toBe(422);
    expect(body['code']).toBe('empty_backlog');
  });

  it('answers 409 tickets_not_read while the project\'s tickets are read, and says what to do (PAN-7682)', async () => {
    mocks.spawnSequencerAgent.mockImplementation(async (_pass: string, { projectKey }: { projectKey: string }) => {
      if (projectKey === 'mind-your-now') throw new mocks.TicketsNotReadError('Overdeck still reads the tickets of mind-your-now from GitHub.');
      return { id: `sequencer-${projectKey}` };
    });

    expect(await post('/api/backlog/sequence/regenerate', { project: 'mind-your-now' })).toEqual({ status: 409, body: {
      code: 'tickets_not_read',
      error: 'Overdeck still reads the tickets of mind-your-now from GitHub. Open the project to have them read now, and start the pass when they are all there.',
    } });
    expect((await post('/api/backlog/sequence/regenerate', { project: 'overdeck' })).status).toBe(200);
  });

  it('answers 404 for an unknown key and 400 when no project resolves', async () => {
    expect((await post('/api/backlog/sequence/regenerate', { project: 'nope' })).status).toBe(404);
    mocks.dashboardKey = null;
    _resetBacklogProjectForTests();
    expect((await post('/api/backlog/sequence/regenerate', {})).status).toBe(400);
    expect(mocks.spawnSequencerAgent).not.toHaveBeenCalled();
  });

  it('clear removes only the named project\'s sequence.md', async () => {
    const od = writeSequenceFile(odRoot);
    const myn = writeSequenceFile(mynRoot);

    const { status } = await post('/api/backlog/sequence/clear', { project: 'mind-your-now' });

    expect(status).toBe(200);
    expect(existsSync(myn)).toBe(false);
    expect(existsSync(od)).toBe(true);
  });
});
