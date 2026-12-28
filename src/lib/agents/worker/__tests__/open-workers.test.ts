/** PAN-7712: which conversations still wait for a worker. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { writeWorkerFacts } from '../facts.js';
import { workerDir, reportsDir } from '../ids.js';
import { listOpenWorkerParents } from '../open-workers.js';
import { writeRemoteStandIn } from '../remote-standin.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7712-workers-'));
  vi.stubEnv('OVERDECK_HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function local(n: number, parentId: string | null): Promise<string> {
  const id = `agent-pan-1-worker-${n}`;
  mkdirSync(workerDir(id), { recursive: true });
  await writeWorkerFacts({ id, issueId: 'PAN-1', parentId, readOnly: false, cwd: home, branch: null, name: null, startedAt: '2026-12-27T18:00:00.000Z' });
  return id;
}
async function remote(n: number, parentId: string, state: 'running' | 'exited'): Promise<void> {
  const id = `agent-pan-2-worker-${n}`;
  mkdirSync(workerDir(id), { recursive: true });
  await writeRemoteStandIn(id, {
    v: 1, environmentId: 'env', label: 'laptop', remoteId: id, parentId, issueId: 'PAN-2', createdAt: '2026-12-27T18:00:00.000Z', state,
    lastSeq: 0, lastSeenAt: null, lastAssistantMessage: null, idleAgeMs: null, unreachableSince: null,
  });
}

it('names the parents of workers that run without a report, here and on a linked machine', async () => {
  const live = new Set([await local(1, 'conv-Lead'), await local(2, 'conv-reported'), await local(4, null)]);
  await local(3, 'conv-ended');
  mkdirSync(reportsDir('agent-pan-1-worker-2'), { recursive: true });
  writeFileSync(join(reportsDir('agent-pan-1-worker-2'), '0001.json'), JSON.stringify({ seq: 1, at: '2026-12-27T18:10:00.000Z', status: 'done', body: 'done' }));
  await remote(1, 'conv-far', 'running');
  await remote(2, 'conv-far-ended', 'exited');

  expect([...await listOpenWorkerParents(live)].sort()).toEqual(['conv-far', 'conv-lead']);
});
