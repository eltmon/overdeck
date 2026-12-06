/**
 * PAN-5986 WI-3: pending agent requests survive a dashboard restart. A
 * "restart" is a second store built over the same `overdeck.db`, as the
 * dashboard's singleton is after `pan reload`.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DashboardCredential } from '../routes/dashboard-auth.js';
import type { SelfCaller } from '../self-caller.js';

vi.mock('../../../lib/activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
}));

const originalOverdeckHome = process.env.OVERDECK_HOME;
const originalDisableDeacon = process.env.OVERDECK_DISABLE_DEACON;
const root = mkdtempSync(join(tmpdir(), 'pan-5986-'));
process.env.OVERDECK_HOME = root;
delete process.env.OVERDECK_DISABLE_DEACON;

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../lib/overdeck/infra.js');
const { agentRequestRecords } = await import('../../../lib/overdeck/agent-request-records.js');
const { agentRequestOwnerDir, createAgentRequests } = await import('../services/agent-requests.js');
const { handleAgentRequestSecret } = await import('../routes/agent-requests.js');

const agent: SelfCaller = { agentId: 'agent-pan-1', agentKind: 'agent', role: 'work', cwd: '/w/feature-pan-1', issueId: 'PAN-1', tmuxSession: null };
const ROOT: DashboardCredential = { kind: 'root-session' };
const START_MS = Date.parse('2026-12-03T12:00:00.000Z');
const SENTINEL = 'sk-pan5986-SENTINEL-value';

function ask(name: string, timeoutMs = 10 * 60_000) {
  return { name, prompt: `Need ${name}`, timeoutMs, label: 'agent-pan-1 · PAN-1' };
}

function restart() {
  return createAgentRequests({ persistence: agentRequestRecords });
}

function createdId(result: ReturnType<ReturnType<typeof restart>['createSecret']>): string {
  if (!result.ok) throw new Error(`create failed: ${result.code}`);
  return result.request.id;
}

let testIndex = 0;

beforeEach(() => {
  testIndex += 1;
  const home = join(root, `home-${testIndex}`);
  mkdirSync(home, { recursive: true });
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
  vi.useFakeTimers();
  vi.setSystemTime(START_MS);
});

afterEach(() => {
  vi.useRealTimers();
  closeOverdeckDatabase();
  process.env.OVERDECK_HOME = root;
});

afterAll(() => {
  if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalOverdeckHome;
  if (originalDisableDeacon === undefined) delete process.env.OVERDECK_DISABLE_DEACON;
  else process.env.OVERDECK_DISABLE_DEACON = originalDisableDeacon;
  rmSync(root, { recursive: true, force: true });
});

describe('agent requests across a dashboard restart (PAN-5986)', () => {
  it('keeps a pending secret request listed and answerable under the same id', async () => {
    const storeA = restart();
    const id = createdId(storeA.createSecret(agent, ask('SIGN_IN_CODE')));
    const before = storeA.listPending();

    const storeB = restart();
    const after = storeB.listPending();
    expect(after).toHaveLength(1);
    expect(after[0]).toEqual(before[0]);
    expect(after[0]).toMatchObject({ id, name: 'SIGN_IN_CODE', prompt: 'Need SIGN_IN_CODE', label: 'agent-pan-1 · PAN-1' });

    const answered = await handleAgentRequestSecret(ROOT, id, JSON.stringify({ value: SENTINEL }), {
      requests: storeB,
      hasActiveAgentToken: async () => true,
    });
    expect(answered).toEqual({ status: 200, body: { requestId: id, status: 'delivered' } });
    await expect(readFile(join(agentRequestOwnerDir(agent), 'secrets', 'SIGN_IN_CODE'), 'utf8')).resolves.toBe(SENTINEL);

    const row = getOverdeckDatabase().prepare('SELECT * FROM agent_requests WHERE id = ?').get(id);
    expect(row).toMatchObject({ status: 'delivered' });
    expect(Object.keys(row ?? {})).not.toContain('value');
    for (const value of Object.values(row ?? {})) {
      expect(String(value)).not.toContain(SENTINEL);
    }
  });

  it('answers a wait in the restarted store when the request is settled there', async () => {
    const id = createdId(restart().createSecret(agent, ask('SIGN_IN_CODE')));

    const storeB = restart();
    const waiting = storeB.wait(id, agent, 50_000);
    storeB.settle(id, 'declined');
    await expect(waiting).resolves.toMatchObject({ id, status: 'declined' });
  });

  it('still answers a delivery made just before the restart', () => {
    const storeA = restart();
    const id = createdId(storeA.createSecret(agent, ask('SIGN_IN_CODE')));
    const file = join(agentRequestOwnerDir(agent), 'secrets', 'SIGN_IN_CODE');
    storeA.settle(id, 'delivered', { file });

    vi.setSystemTime(START_MS + 5 * 60_000);
    expect(restart().getForCaller(id, agent)).toMatchObject({ id, status: 'delivered', result: { file } });
  });

  it('does not reload a request that expired while the dashboard was down', () => {
    const id = createdId(restart().createSecret(agent, ask('SIGN_IN_CODE', 60_000)));

    vi.setSystemTime(START_MS + 61_000);
    const storeB = restart();
    expect(storeB.listPending()).toEqual([]);
    expect(storeB.getForCaller(id, agent)).toBeNull();
    expect(getOverdeckDatabase().prepare('SELECT id FROM agent_requests WHERE id = ?').get(id)).toBeUndefined();
  });

  it('dedupes a machine-link hint asked again after the restart', () => {
    const first = restart().createMachineLink(agent, { hint: 'My Desk Mac', label: 'agent-pan-1 · PAN-1' });
    if (!first.ok) throw new Error('create failed');

    const again = restart().createMachineLink(agent, { hint: ' my desk mac ', label: 'agent-pan-1 · PAN-1' });
    expect(again).toMatchObject({ ok: true, created: false, request: { id: first.request.id, hint: 'My Desk Mac' } });
  });

  it('keeps a peer dashboard singleton in memory only', async () => {
    process.env.OVERDECK_DISABLE_DEACON = '1';
    try {
      vi.resetModules();
      const peer = await import('../services/agent-requests.js');
      const peerInfra = await import('../../../lib/overdeck/infra.js');
      const peerRecords = await import('../../../lib/overdeck/agent-request-records.js');
      expect(peer.agentRequests.createSecret(agent, ask('SIGN_IN_CODE'))).toMatchObject({ ok: true, created: true });

      expect(peerRecords.agentRequestRecords.loadAll()).toEqual([]);
      peerInfra.closeOverdeckDatabase();
    } finally {
      delete process.env.OVERDECK_DISABLE_DEACON;
    }
  });
});
