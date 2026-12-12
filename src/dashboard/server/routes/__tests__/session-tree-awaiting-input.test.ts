/**
 * PAN-5685: treeRowAwaitingInput — the projection answer wins, else a
 * captured screen, else pane detection gated on "tmux lists the session OR
 * the row's backend pane is live" (Herdr agents have no tmux session).
 */
import { describe, expect, it, vi } from 'vitest';

import type { AgentSnapshot } from '@overdeck/contracts';
import type { BackendPane } from '@overdeck/contracts';

import { treeRowAwaitingInput } from '../session-tree-specialists.js';

function herdrPane(overrides: Partial<BackendPane> = {}): BackendPane {
  return {
    id: 'w1:p2',
    agentId: 'agent-x',
    harness: 'claude-code',
    model: 'claude-sonnet-5-5',
    state: 'blocked',
    ...overrides,
  };
}

describe('treeRowAwaitingInput (PAN-5685)', () => {
  it('calls detect for a live Herdr-shaped pane with no tmux session (ac1)', async () => {
    const detect = vi.fn(async () => ({ reason: 'tool_permission' as const, prompt: 'approve?' }));

    const result = await treeRowAwaitingInput({
      agentId: 'agent-x',
      isPlanning: false,
      tmuxSessionNames: new Set(),
      pane: herdrPane(),
      detect,
    });

    expect(detect).toHaveBeenCalledWith('agent-x', { isPlanning: false });
    expect(result).toEqual({ reason: 'tool_permission', prompt: 'approve?' });
  });

  it('returns null and never calls detect for an exited pane with no tmux session (ac2)', async () => {
    const detect = vi.fn(async () => ({ reason: 'tool_permission' as const, prompt: 'approve?' }));

    const result = await treeRowAwaitingInput({
      agentId: 'agent-x',
      isPlanning: false,
      tmuxSessionNames: new Set(),
      pane: herdrPane({ state: 'exited' }),
      detect,
    });

    expect(result).toBeNull();
    expect(detect).not.toHaveBeenCalled();
  });

  it('returns the projection answer without calling detect (ac3)', async () => {
    const detect = vi.fn(async () => ({ reason: 'other' as const, prompt: 'x' }));
    const agentSnapshotsById = new Map<string, AgentSnapshot>([
      [
        'agent-x',
        {
          id: 'agent-x',
          status: 'running',
          hasPendingQuestion: true,
          pendingQuestionReason: 'usage_limit',
          pendingQuestionPrompt: 'You have hit your weekly limit',
        } as AgentSnapshot,
      ],
    ]);

    const result = await treeRowAwaitingInput({
      agentId: 'agent-x',
      isPlanning: false,
      tmuxSessionNames: new Set(),
      agentSnapshotsById,
      detect,
    });

    expect(result).toEqual({ reason: 'usage_limit', prompt: 'You have hit your weekly limit' });
    expect(detect).not.toHaveBeenCalled();
  });

  it('parses a captured screen without calling detect (ac3)', async () => {
    const detect = vi.fn(async () => ({ reason: 'other' as const, prompt: 'x' }));
    const screen = [
      '● Bash(git status)',
      '  ⎿  Run git status in the workspace',
      '',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. Yes, allow all Bash commands in /tmp/project',
      '  3. No',
    ].join('\n');

    const result = await treeRowAwaitingInput({
      agentId: 'agent-x',
      isPlanning: false,
      tmuxSessionNames: new Set(),
      screen,
      detect,
    });

    expect(result).toMatchObject({ reason: 'tool_permission' });
    expect(detect).not.toHaveBeenCalled();
  });

  it('calls detect when tmux lists the session', async () => {
    const detect = vi.fn(async () => ({ reason: 'tool_permission' as const, prompt: 'approve?' }));

    const result = await treeRowAwaitingInput({
      agentId: 'agent-tmux',
      isPlanning: true,
      tmuxSessionNames: new Set(['agent-tmux']),
      detect,
    });

    expect(detect).toHaveBeenCalledWith('agent-tmux', { isPlanning: true });
    expect(result).toEqual({ reason: 'tool_permission', prompt: 'approve?' });
  });

  it('returns null and never calls detect when neither tmux nor a live pane name the agent', async () => {
    const detect = vi.fn(async () => ({ reason: 'tool_permission' as const, prompt: 'approve?' }));

    const result = await treeRowAwaitingInput({
      agentId: 'agent-nowhere',
      isPlanning: false,
      tmuxSessionNames: new Set(),
      detect,
    });

    expect(result).toBeNull();
    expect(detect).not.toHaveBeenCalled();
  });
});
