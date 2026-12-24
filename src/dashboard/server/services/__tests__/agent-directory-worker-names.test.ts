/** PAN-7176: the directory reads a worker's write-once `worker.json` once, not on every build. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import type { AgentState } from '../../../../lib/agents/agent-state-read.js';
import { workerFactsPath } from '../../../../lib/agents/worker/ids.js';
import { buildAgentDirectory } from '../agent-directory.js';

const ID = 'agent-pan-1-worker-2';
let home: string;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'pan-7176-worker-names-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

function writeName(name: string): void {
  const path = workerFactsPath(ID);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ id: ID, issueId: 'PAN-1', name }), 'utf8');
}

async function label(): Promise<string | undefined> {
  const now = Date.parse('2026-12-23T12:00:00.000Z');
  const result = await buildAgentDirectory(24, {
    now: () => now,
    listAgentStates: () => [{
      id: ID, issueId: 'PAN-1', role: 'worker', workspace: '/work/a', harness: 'claude-code', model: 'm',
      status: 'running', startedAt: new Date(now).toISOString(), lastActivity: new Date(now).toISOString(),
    } as unknown as AgentState],
    getBackendPanes: async () => [],
    listConversations: async () => [],
    issueTitles: () => new Map(),
    listExternalEntries: async () => [],
    latestWorkerReportAt: async () => null,
    projectKeyForIssue: () => 'p',
    projectKeyForPath: () => 'p',
  });
  return result.entries.find((entry) => entry.id === ID)?.label;
}

it('asks again while worker.json is missing, then keeps the name it read', async () => {
  expect(await label()).not.toContain('first');
  writeName('first');
  expect(await label()).toContain('first');
  writeName('never written in practice');
  expect(await label()).toContain('first');
});
