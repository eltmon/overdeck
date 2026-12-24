/**
 * Tests for workspace-e5ekl — Conversations domain + Transcripts read service.
 *
 * AC1: ConversationsResolver and ConversationWriter resolve as distinct Context.Services.
 * AC2: TranscriptsResolver exposes only reads; no write path persists changes to a
 *      conversation JSONL file.
 * AC3: Conversation/favorites/file-pointer metadata reads and writes route through
 *      the two doors.
 */
import { afterEach, beforeEach, describe, it, expect } from 'vitest';

import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../helpers/overdeck-test-db.js';
import {
  ConversationsResolver,
  ConversationWriter,
  archiveConversation,
  createConversation,
  getConversationByName,
  getConversationByTmuxSession,
  getConversationStarter,
  getSupervisedConversationByTmuxSession,
  listConversationsInFolder,
  listIssueConversations,
  markConversationEnded,
  setClearedToConvId,
  markConversationRunning,
  reactivateConversationForSpawn,
  updateForkStatus,
  updateSpawnError,
} from '../../../../src/lib/overdeck/conversations.js';

// ── Fake DB ───────────────────────────────────────────────────────────────────

// ── AC1: distinct Context.Services ────────────────────────────────────────────

describe('AC1 — ConversationsResolver and ConversationWriter are distinct Context.Services', () => {
  it('ConversationsResolver service tag differs from ConversationWriter', () => {
    // Using Context.Service identifiers — they are distinct strings
    expect(ConversationsResolver.key).not.toBe(ConversationWriter.key);
  });


});

describe('markConversationRunning failure-state repair', () => {
  let odb: OverdeckTestDb;

  beforeEach(() => {
    odb = setupOverdeckTestDb();
    createConversation({ name: 'repair-me', tmuxSession: 'conv-repair-me', cwd: '/tmp' });
  }, 15_000);

  afterEach(() => {
    teardownOverdeckTestDb(odb);
  });

  it('clears failed fork state and spawn_error when resurrecting', () => {
    updateForkStatus('repair-me', 'failed', 'fork failed');
    updateSpawnError('repair-me', 'spawn failed');
    markConversationEnded('repair-me');

    markConversationRunning('repair-me');

    expect(getConversationByName('repair-me')).toMatchObject({
      status: 'active',
      forkStatus: null,
      forkError: null,
      spawnError: null,
    });
  });

  it('preserves in-flight fork state while clearing spawn_error', () => {
    updateForkStatus('repair-me', 'injecting', 'still working');
    updateSpawnError('repair-me', 'stale failure');
    markConversationEnded('repair-me');

    markConversationRunning('repair-me');

    expect(getConversationByName('repair-me')).toMatchObject({
      status: 'active',
      forkStatus: 'injecting',
      forkError: 'still working',
      spawnError: null,
    });
  });

  it('does not write an already-active row', () => {
    markConversationRunning('repair-me');

    const row = odb.raw().prepare('SELECT changes() AS count').get() as { count: number };
    expect(row.count).toBe(0);
  });
});

describe('reactivateConversationForSpawn (PAN-5804)', () => {
  let odb: OverdeckTestDb;

  beforeEach(() => {
    odb = setupOverdeckTestDb();
  }, 15_000);

  afterEach(() => {
    teardownOverdeckTestDb(odb);
  });

  it('reactivateConversationForSpawn revives an ended row', () => {
    createConversation({ name: 'agent-pan-5804', tmuxSession: 'agent-pan-5804', cwd: '/tmp' });
    markConversationEnded('agent-pan-5804', 1_000);

    reactivateConversationForSpawn({ name: 'agent-pan-5804', tmuxSession: 'agent-pan-5804', cwd: '/tmp' });

    expect(getConversationByName('agent-pan-5804')).toMatchObject({ status: 'active', endedAt: null });
  });
});

describe('getSupervisedConversationByTmuxSession — post-/clear siblings (PAN-3962)', () => {
  let odb: OverdeckTestDb;

  beforeEach(() => {
    odb = setupOverdeckTestDb();
  }, 15_000);

  afterEach(() => {
    teardownOverdeckTestDb(odb);
  });

  function seedClearedPair() {
    createConversation({ name: 'parent', tmuxSession: 'conv-parent', cwd: '/tmp' });
    const sibling = createConversation({ name: 'parent-post-clear-1234abcd', tmuxSession: 'conv-parent', cwd: '/tmp' });
    setClearedToConvId('parent', sibling.id);
    markConversationEnded('parent');
    return sibling;
  }

  it('resolves the shared session to the post-/clear sibling, not the parent', () => {
    const sibling = seedClearedPair();

    expect(getSupervisedConversationByTmuxSession('conv-parent')?.name).toBe(sibling.name);
  });

  it('still prefers the sibling once the sibling itself has ended', () => {
    const sibling = seedClearedPair();
    markConversationEnded(sibling.name);

    expect(getSupervisedConversationByTmuxSession('conv-parent')?.name).toBe(sibling.name);
  });

  it('resolves a lone conversation by its session and ignores archived rows', () => {
    createConversation({ name: 'solo', tmuxSession: 'conv-solo', cwd: '/tmp' });
    expect(getSupervisedConversationByTmuxSession('conv-solo')?.name).toBe('solo');

    archiveConversation('solo');
    expect(getSupervisedConversationByTmuxSession('conv-solo')).toBeNull();
  });
});

describe('getConversationByTmuxSession — session-name tiers (PAN-6426)', () => {
  let odb: OverdeckTestDb;

  beforeEach(() => {
    odb = setupOverdeckTestDb();
  }, 15_000);

  afterEach(() => {
    teardownOverdeckTestDb(odb);
  });

  it('T1: resolves a kept-prefix row (the Flywheel) by its exact name', () => {
    createConversation({ name: 'conv-flywheel', tmuxSession: 'conv-flywheel', cwd: '/tmp' });

    expect(getConversationByTmuxSession('conv-flywheel')?.name).toBe('conv-flywheel');
  });

  it('T2: resolves an ordinary row from its conv-<name> session', () => {
    createConversation({ name: 'foo', tmuxSession: 'conv-foo', cwd: '/tmp' });

    expect(getConversationByTmuxSession('conv-foo')?.name).toBe('foo');
  });

  it('T3: resolves an ordinary row from its bare name', () => {
    createConversation({ name: 'foo', tmuxSession: 'conv-foo', cwd: '/tmp' });

    expect(getConversationByTmuxSession('foo')?.name).toBe('foo');
  });

  it('T4: an active post-/clear pair still resolves to the parent, not the sibling', () => {
    createConversation({ name: 'parent', tmuxSession: 'conv-parent', cwd: '/tmp' });
    const sibling = createConversation({ name: 'parent-post-clear-1234abcd', tmuxSession: 'conv-parent', cwd: '/tmp' });
    setClearedToConvId('parent', sibling.id);

    expect(getConversationByTmuxSession('conv-parent')?.name).toBe('parent');
  });

  it('T5: the exact name wins over the stripped name on a flywheel/conv-flywheel collision', () => {
    createConversation({ name: 'flywheel', tmuxSession: 'conv-flywheel', cwd: '/tmp' });
    createConversation({ name: 'conv-flywheel', tmuxSession: 'conv-flywheel', cwd: '/tmp' });

    expect(getConversationByTmuxSession('conv-flywheel')?.name).toBe('conv-flywheel');
  });

  it('T6: resolves a pipeline-agent row whose session has no conv- prefix', () => {
    createConversation({ name: 'agent-pan-1', tmuxSession: 'agent-pan-1', cwd: '/tmp' });

    expect(getConversationByTmuxSession('agent-pan-1')?.name).toBe('agent-pan-1');
  });

  it('T7: falls back to tmux_session when no row is named after the input', () => {
    createConversation({ name: 'renamed', tmuxSession: 'conv-original', cwd: '/tmp' });

    expect(getConversationByTmuxSession('conv-original')?.name).toBe('renamed');
  });

  it('T8: an archived row never resolves', () => {
    createConversation({ name: 'conv-flywheel', tmuxSession: 'conv-flywheel', cwd: '/tmp' });
    archiveConversation('conv-flywheel');

    expect(getConversationByTmuxSession('conv-flywheel')).toBeNull();
  });
});

// ── AC2: TranscriptsResolver is strictly read-only ────────────────────────────


// ── AC3: reads/writes route through the two doors ────────────────────────────


describe('listIssueConversations (PAN-5271)', () => {
  let odb: OverdeckTestDb;

  beforeEach(() => {
    odb = setupOverdeckTestDb();
  }, 15_000);

  afterEach(() => {
    teardownOverdeckTestDb(odb);
  });

  it('returns the unarchived operator conversations for the issue and skips agent and lane rows', () => {
    createConversation({ name: 'hoff-a', tmuxSession: 'conv-hoff-a', cwd: '/tmp', issueId: 'PAN-5269' });
    createConversation({ name: 'hoff-old', tmuxSession: 'conv-hoff-old', cwd: '/tmp', issueId: 'PAN-5269' });
    archiveConversation('hoff-old');
    createConversation({ name: 'agent-pan-5269-review', tmuxSession: 'agent-pan-5269-review', cwd: '/tmp', issueId: 'PAN-5269' });
    createConversation({
      name: 'hoff-critic', tmuxSession: 'conv-hoff-critic', cwd: '/tmp', issueId: 'PAN-5269',
      parentName: 'hoff-a', lane: { run: 'run-1', key: 'critic', role: 'critic' },
    });
    createConversation({ name: 'other-issue', tmuxSession: 'conv-other-issue', cwd: '/tmp', issueId: 'PAN-1' });

    expect(listIssueConversations('pan-5269').map(c => c.name)).toEqual(['hoff-a']);
  });
});

describe('who runs in a folder, and who started a conversation (PAN-7222)', () => {
  let odb: OverdeckTestDb;
  beforeEach(() => { odb = setupOverdeckTestDb(); }, 15_000);
  afterEach(() => { teardownOverdeckTestDb(odb); });

  it('lists the conversations in the folder and below it, not beside it or archived', () => {
    for (const [name, cwd] of [['in', '/w/a_1'], ['below', '/w/a_1/src'], ['beside', '/w/a_1-next'], ['wild', '/w/aX1/src'], ['old', '/w/a_1']] as const) {
      createConversation({ name, tmuxSession: `conv-${name}`, cwd });
    }
    archiveConversation('old');

    expect(listConversationsInFolder('/w/a_1').map((c) => c.name).sort()).toEqual(['below', 'in']);
  });

  it('answers the recorded starter of a fresh handoff, which has no parent', () => {
    createConversation({ name: 'lead', tmuxSession: 'conv-lead', cwd: '/w' });
    createConversation({ name: 'fresh', tmuxSession: 'conv-fresh', cwd: '/w', startOrigin: { startedBy: 'agent', callerName: 'conv-lead' } });

    expect(getConversationByName('fresh')?.parentConversationName).toBeNull();
    expect(getConversationStarter('fresh')?.name).toBe('lead');
    expect(getConversationStarter('lead')).toBeNull();
  });
});
