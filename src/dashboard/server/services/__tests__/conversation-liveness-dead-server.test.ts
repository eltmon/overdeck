/** PAN-7053: what a Herdr server that does not answer means for the liveness view and the boot repair. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { HerdrServerState } from '../../../../lib/herdr-setup/server-probe.js';

const mocks = vi.hoisted(() => ({ listHerdrAgents: vi.fn(), probeHerdrServer: vi.fn(), census: vi.fn() }));

vi.mock('../../../../lib/terminal-backends/select.js', () => ({
  hostTerminalBackendName: async () => 'herdr',
  herdrSessionName: () => 'overdeck',
  herdrSocketPath: () => '/s/herdr.sock',
}));
vi.mock('../../../../lib/terminal-backends/herdr.js', () => ({ listHerdrAgents: mocks.listHerdrAgents }));
vi.mock('../../../../lib/herdr-setup/server-probe.js', () => ({ probeHerdrServer: mocks.probeHerdrServer }));
vi.mock('../../../../lib/runtime-census.js', () => ({
  getRuntimeCensus: mocks.census,
  refreshRuntimeCensus: mocks.census,
  runtimeCensusHasHarnessProcess: () => true,
}));

const { lastHerdrReadError, readConversationLivenessView } = await import('../conversation-liveness-view.js');
const { repairStaleConversationRows } = await import('../conversation-row-repair.js');

const NOW = Date.parse('2026-12-22T12:00:00.000Z');
const TRANSCRIPT_AT = NOW - 2 * 24 * 60 * 60 * 1000;
const NO_TMUX = { available: false, sessionNames: new Set<string>(), error: 'spawn tmux ENOENT (skipped: not on PATH)' };

/** The real default view of the repair, with only the database and the transcript faked. */
function repair() {
  const markEnded = vi.fn((entries: readonly unknown[]) => entries.length);
  const run = repairStaleConversationRows({
    listRows: () => [{
      name: 'dead', tmuxSession: 'conv-dead', status: 'active', createdAtMs: TRANSCRIPT_AT - 60_000, endedAtMs: null,
      lastAttachedAtMs: null, forkStatus: null, clearedToConvId: null, isAgentRow: false,
    }],
    markEnded,
    lastWriteMs: async () => TRANSCRIPT_AT,
    isRespawnPending: () => false,
    now: () => NOW,
    log: () => undefined,
  });
  return { markEnded, run };
}

function serverIs(state: HerdrServerState): void {
  mocks.probeHerdrServer.mockResolvedValue({ state, detail: state });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.census.mockResolvedValue(NO_TMUX);
  mocks.listHerdrAgents.mockRejectedValue(new Error('connect ECONNREFUSED /s/herdr.sock'));
});

describe('after a host reboot on a Herdr host without tmux', () => {
  it('the boot repair ends the dead conversation once Herdr answers with an empty inventory', async () => {
    mocks.listHerdrAgents.mockResolvedValue([]);
    const { markEnded, run } = repair();
    expect(await run).toEqual({ ran: true, ended: 1 });
    expect(markEnded).toHaveBeenCalledWith([{ name: 'dead', endedAtMs: TRANSCRIPT_AT }]);
    expect(mocks.probeHerdrServer).not.toHaveBeenCalled();
  });

  it('the boot repair also ends it when the Herdr server is proven dead', async () => {
    serverIs('dead');
    const { markEnded, run } = repair();
    expect(await run).toEqual({ ran: true, ended: 1 });
    expect(markEnded).toHaveBeenCalledTimes(1);
  });

  it.each<HerdrServerState>(['listening', 'process-only', 'unknown'])('the boot repair ends nothing while the server is %s', async (state) => {
    serverIs(state);
    const { markEnded, run } = repair();
    expect(await run).toEqual({ ran: false, ended: 0, skipped: 'backend-unanswered' });
    expect(markEnded).not.toHaveBeenCalled();
  });
});

describe('the poll view', () => {
  it('stays unanswered for a dead server, and keeps the Herdr error for the log', async () => {
    serverIs('dead');
    expect(await readConversationLivenessView(false)).toBeNull();
    expect(mocks.probeHerdrServer).not.toHaveBeenCalled();
    expect(lastHerdrReadError()).toBe('connect ECONNREFUSED /s/herdr.sock');

    mocks.listHerdrAgents.mockResolvedValue([]);
    expect(await readConversationLivenessView(false)).not.toBeNull();
    expect(lastHerdrReadError()).toBeNull();
  });
});

it('lists Herdr agents and legacy tmux sessions as live, so rows are backfilled for both', async () => {
  mocks.listHerdrAgents.mockResolvedValue([{ agentId: 'agent-pan-1', state: 'idle' }, { agentId: 'agent-pan-2', state: 'exited' }]);
  expect([...(await readConversationLivenessView(false))!.liveSessions]).toEqual(['agent-pan-1']);
  mocks.census.mockResolvedValue({ available: true, sessionNames: new Set(['agent-old']), error: null });
  expect([...(await readConversationLivenessView(false))!.liveSessions]).toEqual(['agent-pan-1', 'agent-old']);
});
