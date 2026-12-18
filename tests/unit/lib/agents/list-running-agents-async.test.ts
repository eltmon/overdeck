/**
 * PAN-6440: listRunningAgents() reads agent states through the async, cached listing instead of
 * the synchronous scan, and still marks tmuxActive from the runtime census.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/lib/runtime-census.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/runtime-census.js')>();
  return {
    ...actual,
    getRuntimeCensus: vi.fn(async () => ({ tmuxAvailable: true, sessionNames: new Set(['agent-pan-1']) })),
  };
});

import { _resetAgentStateReadCacheForTests } from '../../../../src/lib/agents/agent-state-read.js';
import { listRunningAgents } from '../../../../src/lib/agents/queries.js';

let home: string;
let previousHome: string | undefined;

function writeState(id: string): void {
  mkdirSync(join(home, 'agents', id), { recursive: true });
  writeFileSync(join(home, 'agents', id, 'state.json'), JSON.stringify({
    id, issueId: 'PAN-1', role: 'work', model: 'm', status: 'running', startedAt: 'x', workspace: '/w',
  }));
}

beforeEach(() => {
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'list-running-agents-'));
  process.env.OVERDECK_HOME = home;
  _resetAgentStateReadCacheForTests();
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe('listRunningAgents (PAN-6440)', () => {
  it('lists every agent state and marks tmuxActive from the census', async () => {
    writeState('agent-pan-1');
    writeState('agent-pan-2');
    const agents = await Effect.runPromise(listRunningAgents());
    const byId = new Map(agents.map((agent) => [agent.id, agent.tmuxActive]));
    expect(byId).toEqual(new Map([['agent-pan-1', true], ['agent-pan-2', false]]));
  });
});
