/**
 * PAN-6440: GET /api/agents reads agent states through the real cached async listing, skips
 * non-agent dirs (conv-*), and reads health.json without existsSync.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const root = vi.hoisted(() => {
  const path = `${process.env['TMPDIR'] ?? '/tmp'}/pan-6440-agents-${process.pid}-${Date.now()}`;
  process.env['OVERDECK_HOME'] = `${path}/.overdeck`;
  return path;
});

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => root,
}));

vi.mock('../../../../lib/agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents.js')>()),
  getAgentRuntimeState: () => Effect.succeed(null),
}));
vi.mock('../../../../lib/agents/agent-live-figures.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents/agent-live-figures.js')>()),
  readAgentRunCosts: vi.fn(() => new Map()),
}));
vi.mock('../../services/backend-inventory.js', () => ({ getBackendPanes: vi.fn(async () => []) }));
vi.mock('../../services/derived-issue-state.js', () => ({ loadIssueStatesForIssues: vi.fn(async () => new Map()) }));
vi.mock('../agents/shared.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agents/shared.js')>()),
  readRemoteAgentState: vi.fn(async () => ({})),
}));

mkdirSync(join(root, '.overdeck', 'agents'), { recursive: true });
const { getAgentsRoute } = await import('../agents/listing.js');
const { invalidateAgentsCache } = await import('../agents/shared.js');
const { _resetAgentStateReadCacheForTests } = await import('../../../../lib/agents/agent-state-read.js');

type Row = { id: string; killCount: number };

async function getAgents(): Promise<Row[]> {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/agents'));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(getAgentsRoute), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ),
  );
  const body = (response as unknown as { body: { body: Uint8Array } }).body.body;
  return JSON.parse(new TextDecoder().decode(body)) as Row[];
}

function writeAgent(id: string, health?: Record<string, unknown>): void {
  const dir = join(root, '.overdeck', 'agents', id);
  mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    id, issueId: 'PAN-6440', role: 'work', model: 'm', status: 'running', startedAt: now, lastActivity: now, workspace: '/w',
  }));
  if (health) writeFileSync(join(dir, 'health.json'), JSON.stringify(health));
}

afterAll(() => { rmSync(root, { recursive: true, force: true }); });

describe('GET /api/agents async state reads (PAN-6440)', () => {
  beforeEach(() => {
    rmSync(join(root, '.overdeck', 'agents'), { recursive: true, force: true });
    mkdirSync(join(root, '.overdeck', 'agents'), { recursive: true });
    _resetAgentStateReadCacheForTests();
    invalidateAgentsCache();
  });

  it('lists agent dirs only, not conversation dirs', async () => {
    writeAgent('conv-x');
    writeAgent('agent-y');
    expect((await getAgents()).map((row) => row.id)).toEqual(['agent-y']);
  });

  it('reads killCount from health.json, and 0 without it', async () => {
    writeAgent('agent-a', { killCount: 3 });
    writeAgent('agent-b');
    const rows = new Map((await getAgents()).map((row) => [row.id, row.killCount]));
    expect(rows).toEqual(new Map([['agent-a', 3], ['agent-b', 0]]));
  });
});
