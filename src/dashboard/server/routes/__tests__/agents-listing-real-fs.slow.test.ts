/**
 * PAN-6480: GET /api/agents over real agent directories on disk, answering
 * the plan critique that the mocked scale test (`agents-listing-scale.test.ts`)
 * bypasses the real directory scan. 4,500 historical stopped agents (unknown
 * tracker, 30 days inactive) must cost no per-agent read once the prefilter's
 * one `readRemoteAgentState` check confirms each is not a remote relaunch.
 *
 * `.slow.test.ts`: excluded from the default run (`vitest.config.ts`,
 * `VITEST_INCLUDE_SLOW`) per the fake-timers-over-real-IO rule — this test
 * times genuine file-system reads, so it cannot use fake timers.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const root = vi.hoisted(() => {
  const path = `${process.env['TMPDIR'] ?? '/tmp'}/pan-6480-agents-real-fs-${process.pid}-${Date.now()}`;
  process.env['OVERDECK_HOME'] = `${path}/.overdeck`;
  return path;
});

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => root,
}));

vi.mock('../../../../lib/agents/agent-live-figures.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents/agent-live-figures.js')>()),
  readAgentRunCosts: vi.fn(() => new Map()),
}));

vi.mock('../../services/backend-inventory.js', () => ({
  getBackendPanes: vi.fn(async () => LIVE_IDS.map((id) => (
    { id: `${id}:p0`, terminalId: `${id}:p0`, agentId: id, issue: id.toUpperCase(), role: 'work' as const, state: 'working' as const, harness: 'claude-code', model: 'opus' }
  ))),
}));

vi.mock('../../services/derived-issue-state.js', () => ({
  loadIssueStatesForIssues: vi.fn(async () => new Map()),
}));

vi.mock('../../../../lib/agent-enrichment.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agent-enrichment.js')>()),
  computeAgentEnrichment: vi.fn(async () => ({ hasPendingQuestion: false, pendingQuestionCount: 0 })),
}));

vi.mock('../agents/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/shared.js')>();
  return {
    ...actual,
    // readRemoteAgentState stays real: the prefilter's one check per
    // historical agent is exactly what this test times.
    getWorkspaceLocation: vi.fn(async () => 'local'),
    getGitStatusAsync: vi.fn(async () => null),
  };
});

const HISTORICAL_IDS = Array.from({ length: 4500 }, (_, i) => `agent-hist-${i + 1}`);
const LIVE_IDS = Array.from({ length: 5 }, (_, i) => `agent-live-${i + 1}`);
const RECENT_IDS = Array.from({ length: 3 }, (_, i) => `agent-recent-${i + 1}`);
const TWO_DAY_IDS = Array.from({ length: 2 }, (_, i) => `agent-twoday-${i + 1}`);
const REMOTE_ID = 'agent-remote-1';

const THIRTY_DAYS_AGO = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
const TEN_MINUTES_AGO = new Date(Date.now() - 10 * 60 * 1000).toISOString();
const TWO_DAYS_AGO = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

function writeAgentState(id: string, lastActivity: string): void {
  const dir = join(root, '.overdeck', 'agents', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    id, issueId: id.toUpperCase(), role: 'work', model: 'm', status: 'stopped',
    startedAt: lastActivity, lastActivity, workspace: `/tmp/${id}`,
  }));
}

const { getAgentsRoute } = await import('../agents/listing.js');
const { agentsCache } = await import('../agents/shared.js');
const { markAgentStateServiceInProcess } = await import('../../../../lib/agent-runtime-mirror.js');

async function getAgents(): Promise<Array<{ id: string }>> {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/agents'));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(getAgentsRoute), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ),
  );
  const body = (response as unknown as { body: { body: Uint8Array } }).body.body;
  return JSON.parse(new TextDecoder().decode(body)) as Array<{ id: string }>;
}

describe('GET /api/agents over 4,500 real historical agent directories (PAN-6480)', () => {
  beforeAll(() => {
    mkdirSync(join(root, '.overdeck', 'agents'), { recursive: true });
    for (const id of HISTORICAL_IDS) writeAgentState(id, THIRTY_DAYS_AGO);
    for (const id of LIVE_IDS) writeAgentState(id, TEN_MINUTES_AGO);
    for (const id of RECENT_IDS) writeAgentState(id, TEN_MINUTES_AGO);
    for (const id of TWO_DAY_IDS) writeAgentState(id, TWO_DAYS_AGO);
    writeAgentState(REMOTE_ID, THIRTY_DAYS_AGO);
    writeFileSync(
      join(root, '.overdeck', 'agents', REMOTE_ID, 'remote-state.json'),
      JSON.stringify({ location: 'remote', status: 'running', vmName: 'vm-1' }),
    );
    // Real getAgentRuntimeState falls through to an HTTP self-call unless the
    // in-process mirror flag is set; this flips the same flag the real
    // dashboard server sets at boot, so the 10 candidate rows read the
    // (empty) in-process mirror instead of making a network call.
    Effect.runSync(markAgentStateServiceInProcess());
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    agentsCache.data = null;
    agentsCache.timestamp = 0;
    agentsCache.inFlight = null;
  });

  it('returns exactly the 5 live, 3 recent and the remote-relaunched agent (9 rows), and the smallest of three warm builds is under 500 ms', async () => {
    const coldStart = performance.now();
    const cold = await getAgents();
    console.info(`[PAN-6480] cold build over ${HISTORICAL_IDS.length + 11} real agent dirs: ${(performance.now() - coldStart).toFixed(1)}ms`);

    const expectedIds = [...LIVE_IDS, ...RECENT_IDS, REMOTE_ID].sort();
    expect(cold.map((row) => row.id).sort()).toEqual(expectedIds);

    const warmTimes: number[] = [];
    let warm: Array<{ id: string }> = [];
    for (let i = 0; i < 3; i += 1) {
      agentsCache.data = null;
      agentsCache.timestamp = 0;
      agentsCache.inFlight = null;
      const start = performance.now();
      warm = await getAgents();
      warmTimes.push(performance.now() - start);
    }
    expect(warm.map((row) => row.id).sort()).toEqual(expectedIds);
    expect(Math.min(...warmTimes)).toBeLessThan(500);
  });
});
