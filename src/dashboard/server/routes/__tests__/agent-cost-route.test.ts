/** PAN-7459 FR-6: GET /api/agents/:id/cost reads transcripts, so it follows the same price rules as the recorded cost. */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { encodeClaudeProjectDir } from '../../../../lib/runtimes/storage/claude-code.js';
import { getAgentCostRoute } from '../agents/control.js';

const FIXTURE = join(import.meta.dirname, '../../../../lib/costs/__tests__/fixtures/claude/advisor-session.jsonl');
const original = { HOME: process.env.HOME, OVERDECK_HOME: process.env.OVERDECK_HOME };
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7459-agent-cost-'));
  process.env.HOME = home;
  process.env.OVERDECK_HOME = join(home, '.overdeck');
});

afterEach(() => {
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

describe('GET /api/agents/:id/cost', () => {
  it('counts advisor calls and 1-hour cache writes in the cost, and only the requests in the tokens', async () => {
    const id = 'agent-pan-7459';
    const workspace = join(home, 'work');
    const agentDir = join(home, '.overdeck', 'agents', id);
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'state.json'), JSON.stringify({
      id, issueId: 'PAN-7459', workspace, model: 'claude-opus-5-6', role: 'work', status: 'stopped', startedAt: '2026-12-26T00:00:00.000Z',
    }));
    const projectDir = join(home, '.claude', 'projects', encodeClaudeProjectDir(workspace));
    mkdirSync(projectDir, { recursive: true });
    copyFileSync(FIXTURE, join(projectDir, 'session.jsonl'));

    const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/agents/${id}/cost`));
    const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
      HttpRouter.toHttpEffect(getAgentCostRoute),
      (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
    )));
    const body = JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as { cost: number; model: string; tokens: unknown };

    expect(response.status).toBe(200);
    expect(body.cost).toBeCloseTo(2.8061, 4);
    expect(body).toMatchObject({ model: 'claude-opus-5-6', tokens: { input: 16, output: 7_748, cacheRead: 985_341, cacheWrite: 128_583 } });
  });
});
