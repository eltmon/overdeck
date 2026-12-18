import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  NO_ISSUE_BUCKETS,
  classifySessionBucket,
  reclassifyUnknownCostEvents,
  type ConversationSessionLookup,
} from '../attribution.js';
import {
  setupOverdeckTestDb,
  teardownOverdeckTestDb,
  type OverdeckTestDb,
} from '../../../../tests/helpers/overdeck-test-db.js';
import { findConversationForCostSession } from '../../overdeck/conversations.js';

describe('classifySessionBucket', () => {
  it('returns FLYWHEEL for the legacy flywheel-orchestrator conversation', () => {
    const lookup: ConversationSessionLookup = () => ({ name: 'flywheel-orchestrator' });

    expect(classifySessionBucket({ sessionId: 'session-1' }, lookup)).toBe(NO_ISSUE_BUCKETS.flywheel);
  });

  it('returns FLYWHEEL for the conv-flywheel conversation', () => {
    const lookup: ConversationSessionLookup = () => ({ name: 'conv-flywheel' });

    expect(classifySessionBucket({ sessionId: 'session-1' }, lookup)).toBe(NO_ISSUE_BUCKETS.flywheel);
  });

  it('returns FLYWHEEL for a retired conv-flywheel~<suffix> conversation', () => {
    const lookup: ConversationSessionLookup = () => ({ name: 'conv-flywheel~074a2fec' });

    expect(classifySessionBucket({ sessionId: 'session-1' }, lookup)).toBe(NO_ISSUE_BUCKETS.flywheel);
  });

  it('returns CONVERSATIONS for a conv-flywheel-prefixed name that is not the Flywheel', () => {
    const lookup: ConversationSessionLookup = () => ({ name: 'conv-flywheel-notes' });

    expect(classifySessionBucket({ sessionId: 'session-1' }, lookup)).toBe(NO_ISSUE_BUCKETS.conversations);
  });

  it('returns CONVERSATIONS for any other matched conversation', () => {
    const lookup: ConversationSessionLookup = () => ({ name: 'launch-video' });

    expect(classifySessionBucket({ agentId: 'conv-launch-video' }, lookup)).toBe(NO_ISSUE_BUCKETS.conversations);
  });

  it('returns UNATTRIBUTED when no conversation matches and never returns UNKNOWN', () => {
    const lookup: ConversationSessionLookup = () => null;
    const bucket = classifySessionBucket({ sessionId: 'missing-session' }, lookup);

    expect(bucket).toBe(NO_ISSUE_BUCKETS.unattributed);
    expect(bucket).not.toBe('UNKNOWN');
  });
});

describe('findConversationForCostSession', () => {
  let odb: OverdeckTestDb;

  beforeEach(() => {
    odb = setupOverdeckTestDb();
  });

  afterEach(() => {
    teardownOverdeckTestDb(odb);
  });

  it('returns the conversation name for a conversation_files locator match', () => {
    seedConversation(odb, {
      id: 'conv-uuid-1',
      name: 'launch-video',
      tmuxSession: 'conv-launch-video',
      locator: 'session-123',
    });

    expect(findConversationForCostSession({ sessionId: 'session-123' })).toEqual({ name: 'launch-video' });
    expect(findConversationForCostSession({ sessionId: 'missing' })).toBeNull();
  });

  it('returns the conversation name for a conv-* agentId tmux_session match', () => {
    seedConversation(odb, {
      id: 'conv-uuid-2',
      name: 'operator-chat',
      tmuxSession: 'conv-operator-chat',
      locator: 'session-456',
    });

    expect(findConversationForCostSession({ agentId: 'conv-operator-chat' })).toEqual({ name: 'operator-chat' });
    expect(findConversationForCostSession({ agentId: 'agent-pan-2387' })).toBeNull();
  });

  it('classifies the Flywheel conversation as FLYWHEEL through the real lookup', () => {
    seedConversation(odb, {
      id: 'conv-uuid-fw',
      name: 'conv-flywheel',
      tmuxSession: 'conv-flywheel',
      locator: 'session-fw',
    });

    expect(classifySessionBucket({ agentId: 'conv-flywheel' }, findConversationForCostSession)).toBe(
      NO_ISSUE_BUCKETS.flywheel,
    );
    expect(classifySessionBucket({ sessionId: 'session-fw' }, findConversationForCostSession)).toBe(
      NO_ISSUE_BUCKETS.flywheel,
    );
  });
});

describe('reclassifyUnknownCostEvents (PAN-6436)', () => {
  let odb: OverdeckTestDb;

  beforeEach(() => {
    odb = setupOverdeckTestDb();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    teardownOverdeckTestDb(odb);
  });

  function insertCost(issueId: string, sessionId: string | null, requestId: string): void {
    odb.raw()
      .prepare(
        `INSERT INTO cost_events (ts, issue_id, session_id, input, output, cache_read, cache_write, cost, request_id)
         VALUES (1, ?, ?, 1, 1, 0, 0, 0.01, ?)`,
      )
      .run(issueId, sessionId, requestId);
  }

  it('updates every UNKNOWN row in one transaction and returns the count', () => {
    seedConversation(odb, { id: 'conv-uuid-r', name: 'launch-video', tmuxSession: 'conv-launch-video', locator: 'known' });
    insertCost('UNKNOWN', 'known', 'r1');
    insertCost('UNKNOWN', 'known', 'r2');
    insertCost('UNKNOWN', 'unmatched', 'r3');
    insertCost('PAN-1', 'known', 'r4');
    const execSpy = vi.spyOn(odb.raw(), 'exec');

    expect(reclassifyUnknownCostEvents()).toEqual({ updated: 3 });

    const execCalls = execSpy.mock.calls.map(([sql]) => sql);
    expect(execCalls.filter((sql) => sql === 'BEGIN IMMEDIATE')).toHaveLength(1);
    expect(execCalls.filter((sql) => sql === 'COMMIT')).toHaveLength(1);
    const rows = odb.raw()
      .prepare('SELECT request_id AS requestId, issue_id AS issueId FROM cost_events ORDER BY request_id')
      .all<{ requestId: string; issueId: string }>();
    expect(rows).toEqual([
      { requestId: 'r1', issueId: NO_ISSUE_BUCKETS.conversations },
      { requestId: 'r2', issueId: NO_ISSUE_BUCKETS.conversations },
      { requestId: 'r3', issueId: NO_ISSUE_BUCKETS.unattributed },
      { requestId: 'r4', issueId: 'PAN-1' },
    ]);
  });

  it('returns { updated: 0 } and never begins a transaction when no row is UNKNOWN', () => {
    insertCost('PAN-1', 'known', 'r1');
    const execSpy = vi.spyOn(odb.raw(), 'exec');

    expect(reclassifyUnknownCostEvents()).toEqual({ updated: 0 });
    expect(execSpy.mock.calls.map(([sql]) => sql)).not.toContain('BEGIN IMMEDIATE');
  });
});

function seedConversation(
  odb: OverdeckTestDb,
  input: { id: string; name: string; tmuxSession: string; locator: string },
): void {
  const now = Date.parse('2026-07-06T00:00:00.000Z');
  odb.raw()
    .prepare(
      `INSERT INTO conversations (id, name, tmux_session, status, cwd, created_at)
       VALUES (?, ?, ?, 'active', ?, ?)`,
    )
    .run(input.id, input.name, input.tmuxSession, '/home/eltmon/project', now);
  odb.raw()
    .prepare(
      `INSERT INTO conversation_files (conversation_id, harness, locator, created_at)
       VALUES (?, 'codex', ?, ?)`,
    )
    .run(input.id, input.locator, now);
}
