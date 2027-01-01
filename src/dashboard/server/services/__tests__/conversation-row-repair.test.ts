/** PAN-5804: the boot repair that ends stale active conversation and agent rows. */
import { describe, expect, it, vi } from 'vitest';
import type { ConversationLifecycleRow } from '../../../../lib/overdeck/conversation-lifecycle-rows.js';
import type { ConversationLivenessView } from '../conversation-liveness-view.js';
import { repairStaleConversationRows, type ConversationRowRepairDeps } from '../conversation-row-repair.js';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const WEEKS_AGO = NOW - 21 * 24 * 60 * 60 * 1000;

function row(name: string, overrides: Partial<ConversationLifecycleRow> = {}): ConversationLifecycleRow {
  const isAgentRow = /^(agent|planning|specialist)-/.test(name);
  return {
    name,
    tmuxSession: isAgentRow ? name : `conv-${name}`,
    status: 'active',
    createdAtMs: WEEKS_AGO,
    endedAtMs: null,
    lastAttachedAtMs: null,
    forkStatus: null,
    awaitingStart: null,
    clearedToConvId: null,
    isAgentRow,
    ...overrides,
  };
}

/** A view that lists only `alive` sessions; everything else is gone. */
function view(alive: string[] = [], overrides: Partial<ConversationLivenessView> = {}): ConversationLivenessView {
  const live = new Set(alive);
  return {
    sampledAt: NOW,
    census: {} as ConversationLivenessView['census'],
    graceMs: 90_000,
    liveSessions: live,
    sessionGone: (name) => !live.has(name),
    harnessGone: async () => false,
    harnessAlive: async (name) => live.has(name),
    legacyKnown: true,
    listedAlive: async (name) => (live.has(name) ? 'herdr' : null),
    ...overrides,
  };
}

function deps(rows: ConversationLifecycleRow[], overrides: Partial<ConversationRowRepairDeps> = {}) {
  const markEnded = vi.fn((entries: readonly { name: string; endedAtMs: number }[]) => entries.length);
  return {
    markEnded,
    all: {
      readView: async () => view(),
      listRows: () => rows,
      markEnded,
      lastWriteMs: async () => null,
      agentLaunchMs: async () => null,
      isRespawnPending: () => false,
      now: () => NOW,
      log: () => undefined,
      ...overrides,
    } satisfies ConversationRowRepairDeps,
  };
}

describe('repairStaleConversationRows', () => {
  it('ends rows whose session is gone, dating ended_at from the transcript', async () => {
    const transcriptAt = WEEKS_AGO + 60_000;
    const { all, markEnded } = deps([row('20261110-dead'), row('20261110-live')], {
      readView: async () => view(['conv-20261110-live']),
      lastWriteMs: async (session) => (session === 'conv-20261110-dead' ? transcriptAt : null),
    });

    const result = await repairStaleConversationRows(all);

    expect(result).toEqual({ ran: true, ended: 1 });
    expect(markEnded).toHaveBeenCalledWith([{ name: '20261110-dead', endedAtMs: transcriptAt }]);
  });

  it('ends a row whose session remains but whose harness is gone', async () => {
    const { all, markEnded } = deps([row('agent-pan-1')], {
      readView: async () => view(['agent-pan-1'], { harnessGone: async () => true }),
    });

    expect(await repairStaleConversationRows(all)).toEqual({ ran: true, ended: 1 });
    expect(markEnded).toHaveBeenCalledWith([{ name: 'agent-pan-1', endedAtMs: WEEKS_AGO }]);
  });

  it('ends nothing and reports backend-unanswered when the view is null', async () => {
    const { all, markEnded } = deps([row('20261110-dead')], { readView: async () => null });

    expect(await repairStaleConversationRows(all)).toEqual({ ran: false, ended: 0, skipped: 'backend-unanswered' });
    expect(markEnded).not.toHaveBeenCalled();
  });

  it('ends nothing and reports census-unknown when the view does not vouch for legacy tmux', async () => {
    const { all, markEnded } = deps([row('20261110-dead')], {
      readView: async () => view([], { legacyKnown: false }),
    });

    expect(await repairStaleConversationRows(all)).toEqual({ ran: false, ended: 0, skipped: 'census-unknown' });
    expect(markEnded).not.toHaveBeenCalled();
  });

  it('keeps rows inside spawn grace, mid-respawn, or with an in-flight fork', async () => {
    const { all, markEnded } = deps([
      row('20261201-young', { createdAtMs: NOW - 30_000 }),
      row('20261110-attached', { lastAttachedAtMs: NOW - 60_000 }),
      row('20261110-respawning'),
      row('20261110-handoff', { forkStatus: 'handoff' }),
      row('20261110-failed-fork', { forkStatus: 'failed' }),
    ], { isRespawnPending: (session) => session === 'conv-20261110-respawning' });

    expect(await repairStaleConversationRows(all)).toEqual({ ran: true, ended: 1 });
    expect(markEnded).toHaveBeenCalledWith([{ name: '20261110-failed-fork', endedAtMs: WEEKS_AGO }]);
  });

  it('keeps an agent row whose state.json lastResumeAt is inside the grace even though created_at is weeks old', async () => {
    const { all, markEnded } = deps([row('agent-pan-2')], {
      agentLaunchMs: async (id) => (id === 'agent-pan-2' ? NOW - 20_000 : null),
    });

    expect(await repairStaleConversationRows(all)).toEqual({ ran: true, ended: 0 });
    expect(markEnded).not.toHaveBeenCalled();
  });

  it('keeps a row that waits an hour for its first start (PAN-8169)', async () => {
    const { all, markEnded } = deps([
      row('20261201-waiting', { createdAtMs: NOW - 60 * 60_000, awaitingStart: 'waiting' }),
      row('20261201-attempt', { createdAtMs: NOW - 60 * 60_000, awaitingStart: 'token-1' }),
      row('20261201-failed', { createdAtMs: NOW - 60 * 60_000, awaitingStart: 'failed' }),
    ]);

    expect(await repairStaleConversationRows(all)).toEqual({ ran: true, ended: 0 });
    expect(markEnded).not.toHaveBeenCalled();
  });

  it('leaves the conv-flywheel row to the poller', async () => {
    const { all, markEnded } = deps([row('flywheel', { tmuxSession: 'conv-flywheel' })]);

    expect(await repairStaleConversationRows(all)).toEqual({ ran: true, ended: 0 });
    expect(markEnded).not.toHaveBeenCalled();
  });
});
