/**
 * PAN-6440: GET /api/backlog/sequencer-status reads the sequencer transcript incrementally.
 * Each poll parses only the bytes appended since the last one, and a truncated or replaced
 * transcript starts the count over.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  transcript: '',
  transcripts: {} as Record<string, string>,
  readPositions: [] as number[],
  registry: [] as Array<{ key: string; config: Record<string, unknown> }>,
}));

// PAN-1999: the dashboard directory is the overdeck project.
vi.mock('../../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/projects.js')>();
  return {
    ...actual,
    listProjectsSync: () => mocks.registry,
    resolveProjectKeyForCwdAsync: async () => 'overdeck',
    findProjectByPath: () => null,
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: (async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const read = handle.read.bind(handle) as (...a: unknown[]) => Promise<{ bytesRead: number; buffer: Buffer }>;
      (handle as unknown as { read: unknown }).read = (...a: unknown[]) => {
        mocks.readPositions.push(a[3] as number);
        return read(...a);
      };
      return handle;
    }) as typeof actual.open,
  };
});

vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getIssues: () => [] }),
}));
vi.mock('../../../../src/lib/backlog/sequencer-agent.js', () => ({
  LEGACY_SEQUENCER_AGENT_ID: 'sequencer-runner',
  sequencerProjectKeyForRoot: vi.fn(async () => 'overdeck'),
  getSequencerRunStatus: vi.fn(async () => ({ running: true, startedAt: '2026-12-12T00:00:00.000Z' })),
  spawnSequencerAgent: vi.fn(),
}));
vi.mock('../../../../src/dashboard/server/routes/jsonl-resolver.js', () => ({
  resolvePiSessionPath: vi.fn(async (agentId: string) => mocks.transcripts[agentId] ?? mocks.transcript),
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

import { _resetSequencerStatusForTests, backlogRouteLayer } from '../../../../src/dashboard/server/routes/backlog.js';
import { _resetBacklogProjectForTests } from '../../../../src/dashboard/server/routes/backlog-project.js';

const assistant = (text: string) => JSON.stringify({ message: { role: 'assistant', content: text } });

async function poll(query = ''): Promise<{ processed: number; total: number; project?: string | null }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/backlog/sequencer-status${query}`));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(backlogRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ),
  );
  const body = (response.body as { body?: Uint8Array }).body;
  return JSON.parse(new TextDecoder().decode(body)) as { processed: number; total: number; project?: string | null };
}

describe('GET /api/backlog/sequencer-status (PAN-6440)', () => {
  let root: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sequencer-status-'));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root);
    mocks.transcript = join(root, 'sequencer.jsonl');
    mocks.readPositions = [];
    mocks.transcripts = {};
    mocks.registry = [];
    _resetSequencerStatusForTests();
    _resetBacklogProjectForTests();
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });

  it('counts existing ids, then reads only the appended bytes', async () => {
    const first = assistant('PAN-1 then PAN-2') + '\n' + JSON.stringify({ message: { role: 'user', content: 'PAN-9' } }) + '\n';
    writeFileSync(mocks.transcript, first);
    expect((await poll()).processed).toBe(2);

    appendFileSync(mocks.transcript, assistant('PAN-3') + '\n');
    expect((await poll()).processed).toBe(3);
    expect(mocks.readPositions).toEqual([0, Buffer.byteLength(first)]);
  });

  it('starts over when the transcript is truncated', async () => {
    writeFileSync(mocks.transcript, assistant('PAN-1 PAN-2 PAN-3') + '\n');
    expect((await poll()).processed).toBe(3);
    writeFileSync(mocks.transcript, assistant('PAN-4') + '\n');
    expect((await poll()).processed).toBe(1);
  });

  it('counts a line split across two appends once', async () => {
    const line = assistant('PAN-1 PAN-2');
    writeFileSync(mocks.transcript, line.slice(0, 10));
    expect((await poll()).processed).toBe(0);
    appendFileSync(mocks.transcript, line.slice(10) + '\n');
    expect((await poll()).processed).toBe(2);
    expect((await poll()).processed).toBe(2);
  });

  it('counts a final record with no trailing newline', async () => {
    writeFileSync(mocks.transcript, assistant('PAN-1') + '\n' + assistant('PAN-2'));
    expect((await poll()).processed).toBe(2);
  });

  it('starts over when another file of equal size replaces the transcript', async () => {
    writeFileSync(mocks.transcript, assistant('PAN-1 PAN-2') + '\n');
    expect((await poll()).processed).toBe(2);
    const other = join(root, 'other.jsonl');
    writeFileSync(other, assistant('PAN-7 PAN-8') + '\n');
    renameSync(other, mocks.transcript);
    const result = await poll();
    expect(result.processed).toBe(2);
    appendFileSync(mocks.transcript, assistant('PAN-1') + '\n');
    expect((await poll()).processed).toBe(3);
  });

  it('shares one read between concurrent polls', async () => {
    writeFileSync(mocks.transcript, assistant('PAN-1 PAN-2') + '\n');
    const [a, b] = await Promise.all([poll(), poll()]);
    expect(a.processed).toBe(2);
    expect(b.processed).toBe(2);
    expect(mocks.readPositions).toEqual([0]);
    expect((await poll()).processed).toBe(2);
  });
});

describe('GET /api/backlog/sequencer-status per project (PAN-1999)', () => {
  let odRoot: string;
  let mynRoot: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    odRoot = mkdtempSync(join(tmpdir(), 'seq-status-od-'));
    mynRoot = mkdtempSync(join(tmpdir(), 'seq-status-myn-'));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(odRoot);
    mocks.registry = [
      { key: 'overdeck', config: { name: 'Overdeck', path: odRoot } },
      { key: 'mind-your-now', config: { name: 'Mind Your Now', path: mynRoot } },
    ];
    mocks.transcripts = {
      'sequencer-overdeck': join(odRoot, 'od.jsonl'),
      'sequencer-mind-your-now': join(mynRoot, 'myn.jsonl'),
    };
    mocks.readPositions = [];
    _resetSequencerStatusForTests();
    _resetBacklogProjectForTests();
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    rmSync(odRoot, { recursive: true, force: true });
    rmSync(mynRoot, { recursive: true, force: true });
  });

  it('keeps each project\'s processed count when polls alternate', async () => {
    writeFileSync(mocks.transcripts['sequencer-overdeck']!, assistant('PAN-1 PAN-2') + '\n');
    writeFileSync(mocks.transcripts['sequencer-mind-your-now']!, assistant('MIN-1') + '\n');

    expect(await poll()).toMatchObject({ processed: 2, project: 'overdeck' });
    expect(await poll('?project=mind-your-now')).toMatchObject({ processed: 1, project: 'mind-your-now' });

    appendFileSync(mocks.transcripts['sequencer-overdeck']!, assistant('PAN-3') + '\n');
    appendFileSync(mocks.transcripts['sequencer-mind-your-now']!, assistant('MIN-2') + '\n');
    expect((await poll()).processed).toBe(3);
    expect((await poll('?project=mind-your-now')).processed).toBe(2);
    // Each transcript was read from 0 once, then only from its own last offset.
    expect(mocks.readPositions.filter((position) => position === 0)).toHaveLength(2);
  });

  it('answers 404 for an unknown project key', async () => {
    const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/backlog/sequencer-status?project=nope'));
    const response = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(HttpRouter.toHttpEffect(backlogRouteLayer), (app) =>
          Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
      ),
    );
    expect(response.status).toBe(404);
  });
});
