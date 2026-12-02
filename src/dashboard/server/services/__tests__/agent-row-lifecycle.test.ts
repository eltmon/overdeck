/** PAN-5804: the agent row pass ends and revives agent conversation rows through the liveness oracle. */
import { describe, expect, it, vi } from 'vitest';
import type { LivenessVerdict } from '../../../../lib/agents/liveness.js';
import type { ConversationLifecycleRow } from '../../../../lib/overdeck/conversation-lifecycle-rows.js';
import type { TerminalBackendName } from '../../../../lib/terminal-backends/types.js';
import type { ConversationLivenessView } from '../conversation-liveness-view.js';
import { pollAgentConversationRows, type AgentRowLifecycleDeps } from '../agent-row-lifecycle.js';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const OLD = NOW - 60 * 60 * 1000;
const DEAD: LivenessVerdict = { alive: false, reason: 'no-session' } as LivenessVerdict;
const INDETERMINATE: LivenessVerdict = { alive: false, reason: 'runtime-indeterminate' } as LivenessVerdict;
const ALIVE: LivenessVerdict = { alive: true, paneAlive: true };

function row(name: string, overrides: Partial<ConversationLifecycleRow> = {}): ConversationLifecycleRow {
  return {
    name,
    tmuxSession: name,
    status: 'active',
    createdAtMs: OLD,
    endedAtMs: null,
    lastAttachedAtMs: null,
    forkStatus: null,
    clearedToConvId: null,
    isAgentRow: true,
    ...overrides,
  };
}

function view(listed: Record<string, TerminalBackendName> = {}): ConversationLivenessView {
  return {
    sampledAt: NOW,
    census: {} as ConversationLivenessView['census'],
    graceMs: 90_000,
    sessionGone: (name) => !(name in listed),
    harnessGone: async () => false,
    harnessAlive: async (name) => name in listed,
    legacyKnown: true,
    listedAlive: async (name) => listed[name] ?? null,
  };
}

function deps(rows: ConversationLifecycleRow[], verdict: LivenessVerdict, overrides: Partial<AgentRowLifecycleDeps> = {}) {
  const all = {
    listRows: () => rows,
    isAlive: vi.fn(async (_id: string, _deps?: unknown) => verdict),
    agentLaunchMs: async () => null,
    isRespawnPending: () => false,
    closeCompanionTerminal: vi.fn(async () => undefined),
    markEnded: vi.fn(),
    markRunning: vi.fn(),
    reread: (name: string) => {
      const found = rows.find((candidate) => candidate.name === name);
      return found ? { status: found.status, archivedAt: null, releasedTo: null } : null;
    },
    now: () => NOW,
    log: () => undefined,
    ...overrides,
  };
  return all;
}

describe('pollAgentConversationRows', () => {
  it('ends an active agent row the view does not list once isAlive confirms it dead', async () => {
    const d = deps([row('agent-pan-1')], DEAD);

    expect(await pollAgentConversationRows(view(), d)).toEqual({ ended: 1, revived: 0 });
    expect(d.markEnded).toHaveBeenCalledWith('agent-pan-1');
    expect(d.closeCompanionTerminal).toHaveBeenCalledWith('agent-pan-1');
  });

  it('keeps a row whose isAlive verdict is runtime-indeterminate', async () => {
    const d = deps([row('agent-pan-1')], INDETERMINATE);

    expect(await pollAgentConversationRows(view(), d)).toEqual({ ended: 0, revived: 0 });
    expect(d.markEnded).not.toHaveBeenCalled();
  });

  it('never probes or ends a row the view lists alive', async () => {
    const d = deps([row('agent-pan-1')], DEAD);

    await pollAgentConversationRows(view({ 'agent-pan-1': 'herdr' }), d);

    expect(d.isAlive).not.toHaveBeenCalled();
    expect(d.markEnded).not.toHaveBeenCalled();
  });

  it('keeps rows inside the grace by created_at or by the state.json launch time', async () => {
    const d = deps([
      row('agent-young', { createdAtMs: NOW - 30_000 }),
      row('agent-relaunched'),
    ], DEAD, { agentLaunchMs: async (id) => (id === 'agent-relaunched' ? NOW - 10_000 : null) });

    expect(await pollAgentConversationRows(view(), d)).toEqual({ ended: 0, revived: 0 });
    expect(d.isAlive).not.toHaveBeenCalled();
  });

  it('does not end a row another writer archived after the list', async () => {
    const d = deps([row('agent-pan-1')], DEAD, {
      reread: () => ({ status: 'active', archivedAt: '2026-12-01T11:59:00.000Z', releasedTo: null }),
    });

    expect(await pollAgentConversationRows(view(), d)).toEqual({ ended: 0, revived: 0 });
    expect(d.markEnded).not.toHaveBeenCalled();
  });

  it('revives an ended agent row the view lists alive once isAlive confirms it', async () => {
    const d = deps([row('agent-pan-1', { status: 'ended', endedAtMs: OLD })], ALIVE);

    expect(await pollAgentConversationRows(view({ 'agent-pan-1': 'tmux' }), d)).toEqual({ ended: 0, revived: 1 });
    expect(d.markRunning).toHaveBeenCalledTimes(1);
    expect(d.markRunning).toHaveBeenCalledWith('agent-pan-1');
  });

  it('revives an agent the view lists on Herdr while tmux is selected, confirming with isAlive(id, { backend: herdr })', async () => {
    const d = deps([row('agent-pan-1', { status: 'ended', endedAtMs: OLD })], ALIVE);

    await pollAgentConversationRows(view({ 'agent-pan-1': 'herdr' }), d);

    expect(d.isAlive).toHaveBeenCalledWith('agent-pan-1', { backend: 'herdr' });
    expect(d.markRunning).toHaveBeenCalledWith('agent-pan-1');
  });

  it('does not revive an ended row the view does not list', async () => {
    const d = deps([row('agent-pan-1', { status: 'ended', endedAtMs: OLD })], ALIVE);

    expect(await pollAgentConversationRows(view(), d)).toEqual({ ended: 0, revived: 0 });
    expect(d.isAlive).not.toHaveBeenCalled();
  });

  it('probes at most 50 agents per tick', async () => {
    const rows = Array.from({ length: 120 }, (_, i) => row(`agent-pan-${i}`, { createdAtMs: OLD - i }));
    const d = deps(rows, INDETERMINATE);

    await pollAgentConversationRows(view(), d);

    expect(d.isAlive).toHaveBeenCalledTimes(50);
  });
});
