import { describe, expect, it } from 'vitest';
import { resolveConversationStatus, type ConversationStatusInput } from '../conversationStatus';

const base: ConversationStatusInput = {
  isAwaitingPermission: false,
  isCompacting: false,
  usageLimited: false,
  offlineLinked: false,
};

describe('resolveConversationStatus (PAN-6564 §4.3)', () => {
  // One case per row of the priority table, each condition alone. PAN-7110: a fork in
  // flight, a failure and a stall name themselves on the meta line.
  it.each<[string, Partial<ConversationStatusInput>, string, string, string | null]>([
    ['1 forking (summarizing)', { forkStatus: 'summarizing' }, 'live', 'Forking', 'Summarizing…'],
    ['1 forking (spawning)', { forkStatus: 'spawning' }, 'live', 'Forking', 'Spawning…'],
    ['1 forking (injecting)', { forkStatus: 'injecting' }, 'live', 'Forking', 'Injecting…'],
    // Review PAN-6564: the server also writes 'handoff' while a handoff document is written.
    ['1 forking (handoff)', { forkStatus: 'handoff' }, 'live', 'Forking', 'Handing off…'],
    // PAN-8169: a conversation that waits for its start says what it needs, also with a raw reason stored.
    ['2 getting ready', { startWait: { state: 'working', line: 'Installing Claude Code', action: null } }, 'live', 'Getting ready', 'Getting ready'],
    ['2 waits for a sign-in', { startWait: { state: 'needs-you', line: 'Sign in to Claude Code to continue', action: null } }, 'needs-you', 'Sign in to Claude Code to continue', 'Needs you'],
    ['2 did not start', { startWait: { state: 'failed', line: 'Claude Code did not start', action: null }, spawnError: 'boom' }, 'error', 'Did not start', 'Did not start'],
    ['2 spawn failed', { spawnError: 'boom' }, 'error', 'Spawn failed', 'Spawn failed'],
    ['2 fork failed', { forkStatus: 'failed' }, 'error', 'Fork failed', 'Fork failed'],
    ['3 awaiting permission', { isAwaitingPermission: true }, 'needs-you', 'Waiting for approval', 'Needs you'],
    ['3 waiting call from the list (PAN-7057)', { approvalWaitingSince: '2026-12-21T14:56:09Z', nowMs: Date.parse('2026-12-22T13:27:20Z'), isWorking: true, sessionAlive: true, pendingInputCount: 1 },
      'needs-you', 'Waiting for approval, 22 h', 'Needs you'],
    ['4 usage limited', { usageLimited: true }, 'limited', 'Blocked on usage limit', 'Limited'],
    ['5 pending input', { pendingInputCount: 2 }, 'needs-you', 'Needs your input', 'Needs you'],
    // PAN-7006: a live, idle-looking session whose first message never started a turn.
    ['5 first message unsent', { firstMessageUnsent: true, sessionAlive: true }, 'needs-you', 'First message not sent: open the terminal', 'Needs you'],
    ['6 stalled', { stalledSince: '2026-12-14T10:00:00Z' }, 'stuck', 'Agent stalled', 'Stalled'],
    ['7 compacting', { isCompacting: true }, 'live', 'Compacting', 'Working'],
    ['8 working, no tool', { isWorking: true }, 'live', 'Thinking', 'Working'],
    ['8 working, bash tool', { isWorking: true, currentTool: 'Bash' }, 'live', 'Running command', 'Working'],
    // PAN-7020: the turn ended but a background command it started still runs.
    ['9 background tasks (2)', { runningBackgroundTaskCount: 2, sessionAlive: true }, 'live', 'Waiting on 2 background tasks', 'Waiting'],
    ['9 background tasks (1)', { runningBackgroundTaskCount: 1, sessionAlive: true }, 'live', 'Waiting on 1 background task', 'Waiting'],
    ['9 offline linked', { offlineLinked: true, sessionAlive: true }, 'offline', 'Offline', null],
    ['10 idle', { sessionAlive: true }, 'idle', 'Idle', null],
    ['11 ended', {}, 'ended', 'Ended', null],
  ])('%s', (_name, fields, kind, label, activityWord) => {
    const result = resolveConversationStatus({ ...base, ...fields });
    expect(result.kind).toBe(kind);
    expect(result.label).toBe(label);
    expect(result.activityWord).toBe(activityWord);
  });

  it('gives the reason behind a failure, a stall and a fork step for the activity tooltip (PAN-7110)', () => {
    expect(resolveConversationStatus({ ...base, startWait: { state: 'failed', line: 'Claude Code did not start', action: null }, spawnError: 'boom' }).detail).toBe('Claude Code did not start');
    expect(resolveConversationStatus({ ...base, spawnError: 'quota exhausted' }).detail).toBe('quota exhausted');
    expect(resolveConversationStatus({ ...base, forkStatus: 'failed', forkError: 'no session file' }).detail).toBe('no session file');
    expect(resolveConversationStatus({ ...base, forkStatus: 'failed' }).detail).toBe('Fork failed');
    expect(resolveConversationStatus({ ...base, forkStatus: 'spawning' }).detail).toBe('Fork: spawning');
    expect(resolveConversationStatus({ ...base, stalledSince: '2026-12-14T10:00:00Z' }).detail).toMatch(/^Waiting on agent: no activity since \d\d:\d\d$/);
    expect(resolveConversationStatus({ ...base, sessionAlive: true }).detail).toBeNull();
  });

  it('pulses the permission alert, the pending-input and unsent marks, and compacting only', () => {
    expect(resolveConversationStatus({ ...base, isAwaitingPermission: true }).pulse).toBe(true);
    expect(resolveConversationStatus({ ...base, pendingInputCount: 1 }).pulse).toBe(true);
    expect(resolveConversationStatus({ ...base, firstMessageUnsent: true, sessionAlive: true }).pulse).toBe(true);
    expect(resolveConversationStatus({ ...base, isCompacting: true }).pulse).toBe(true);
    expect(resolveConversationStatus({ ...base, isWorking: true }).pulse).toBe(false);
    expect(resolveConversationStatus({ ...base, sessionAlive: true }).pulse).toBe(false);
  });

  it('gives the row the wait to show, for a waiting call only (PAN-7057)', () => {
    const waiting = { approvalWaitingSince: '2026-12-21T14:56:09Z', nowMs: Date.parse('2026-12-22T13:27:20Z') };
    expect(resolveConversationStatus({ ...base, ...waiting }).approvalWait).toBe('Waiting for approval, 22 h');
    expect(resolveConversationStatus({ ...base, pendingInputCount: 1 }).approvalWait).toBeNull();
  });

  it('names the glyph by variant, independent of the label copy', () => {
    expect(resolveConversationStatus({ ...base, forkStatus: 'handoff' }).variant).toBe('forking');
    expect(resolveConversationStatus({ ...base, isCompacting: true }).variant).toBe('compacting');
    expect(resolveConversationStatus({ ...base, isAwaitingPermission: true }).variant).toBe('permission');
    expect(resolveConversationStatus({ ...base, pendingInputCount: 1 }).variant).toBe('pending-input');
    // A Codex approval opens its dialog from the pending-input glyph.
    const codex = { approvalWaitingSince: '2026-12-21T14:56:09Z', pendingInputCount: 1, pendingAskUserQuestion: { toolUseId: 'codex-approval:conv-x:1' } };
    expect(resolveConversationStatus({ ...base, ...codex }).variant).toBe('pending-input');
    expect(resolveConversationStatus({ ...base, firstMessageUnsent: true, sessionAlive: true }).variant).toBe('unsent');
    // An ended row never asks for the terminal, even with a stale flag (CodeRabbit 5006852492).
    expect(resolveConversationStatus({ ...base, firstMessageUnsent: true }).variant).toBe('ended');
    expect(resolveConversationStatus({ ...base, isWorking: true }).variant).toBe('working');
    expect(resolveConversationStatus({ ...base, forkStatus: 'failed' }).variant).toBe('fork-failed');
  });

  it('treats a handoff fork with no live session as forking, not ended', () => {
    const result = resolveConversationStatus({ ...base, forkStatus: 'handoff', sessionAlive: false });
    expect(result.kind).toBe('live');
    expect(result.activityWord).toBe('Handing off…');
  });

  describe('priority conflicts', () => {
    it('spawnError beats isWorking', () => {
      expect(resolveConversationStatus({ ...base, spawnError: 'boom', isWorking: true }).kind).toBe('error');
    });

    it('isAwaitingPermission beats pendingInputCount', () => {
      expect(resolveConversationStatus({ ...base, isAwaitingPermission: true, pendingInputCount: 1 }).label)
        .toBe('Waiting for approval');
    });

    it('a broken connection is not idle, and a usage limit beats it (PAN-7651)', () => {
      const connectionBreak = 'Connection to Claude broke, goes on by itself';
      expect(resolveConversationStatus({ ...base, sessionAlive: true, connectionBreak })).toMatchObject({ kind: 'stuck', variant: 'stalled', label: connectionBreak, activityWord: 'Connection broke' });
      expect(resolveConversationStatus({ ...base, usageLimited: true, connectionBreak }).kind).toBe('limited');
      expect(resolveConversationStatus({ ...base, sessionAlive: true, connectionBreak: null }).kind).toBe('idle');
    });

    it('usageLimited beats pendingInputCount', () => {
      expect(resolveConversationStatus({ ...base, usageLimited: true, pendingInputCount: 1 }).kind).toBe('limited');
    });

    it('isWorking beats runningBackgroundTaskCount', () => {
      expect(resolveConversationStatus({ ...base, isWorking: true, runningBackgroundTaskCount: 2, sessionAlive: true }).variant)
        .toBe('working');
    });

    it('a dead session with runningBackgroundTaskCount reads as ended', () => {
      expect(resolveConversationStatus({ ...base, runningBackgroundTaskCount: 2, sessionAlive: false }).kind).toBe('ended');
    });

    it('pendingInputCount beats runningBackgroundTaskCount', () => {
      expect(resolveConversationStatus({ ...base, pendingInputCount: 1, runningBackgroundTaskCount: 2, sessionAlive: true }).variant)
        .toBe('pending-input');
    });
  });
});
