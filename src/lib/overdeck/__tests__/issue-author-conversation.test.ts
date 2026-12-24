/** PAN-7274: which conversation wrote an issue's change, and whether a prompt reached it since. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase, type SqliteDatabase } from '../../database/driver.js';

let db: SqliteDatabase;
const mocks = vi.hoisted(() => ({ signed: vi.fn(), bySession: vi.fn(), linked: vi.fn() }));
vi.mock('../infra.js', () => ({ getOverdeckDatabase: () => db }));
vi.mock('../../git/attributed-commits.js', () => ({ newestTrailerValue: mocks.signed }));
vi.mock('../conversations.js', () => ({ getConversationByTmuxSession: mocks.bySession, listIssueConversations: mocks.linked }));

import { conversationStartedSince, findAuthorConversation, sessionHadTurnSince } from '../issue-author-conversation.js';

const row = (name: string, extra: Record<string, unknown> = {}) => ({
  name, tmuxSession: `conv-${name}`, status: 'active', archivedAt: null, createdAt: '2026-12-24T08:00:00.000Z', ...extra,
});
const input = { issueId: 'PAN-7255', workspacePath: '/ws', base: 'origin/main' };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.linked.mockReturnValue([]);
});

describe('findAuthorConversation', () => {
  it('names the conversation that signed the newest commit, although it is linked to another issue', async () => {
    mocks.signed.mockResolvedValue('conv-e393');
    mocks.bySession.mockReturnValue(row('e393'));
    mocks.linked.mockReturnValue([row('other')]);
    await expect(findAuthorConversation(input)).resolves.toEqual({ name: 'e393', session: 'conv-e393' });
    expect(mocks.signed.mock.calls[0]![0].skip('conv-flywheel')).toBe(true);
  });

  it('falls back to a conversation of the issue: the author is archived, or git has no answer', async () => {
    mocks.linked.mockReturnValue([row('flywheel'), row('ended', { status: 'ended' }), row('live')]);
    mocks.signed.mockResolvedValue('conv-old');
    mocks.bySession.mockReturnValue(row('old', { archivedAt: '2026-12-24T00:00:00.000Z' }));
    await expect(findAuthorConversation(input)).resolves.toEqual({ name: 'live', session: 'conv-live' });
    mocks.signed.mockRejectedValue(new Error('not a git repository'));
    await expect(findAuthorConversation(input)).resolves.toEqual({ name: 'live', session: 'conv-live' });
  });

  it('is null when nobody is known', async () => {
    mocks.signed.mockResolvedValue(null);
    await expect(findAuthorConversation(input)).resolves.toBeNull();
  });
});

describe('conversationStartedSince', () => {
  it('names a conversation that was started on the issue after the time', () => {
    mocks.linked.mockReturnValue([row('new', { createdAt: '2026-12-24T10:00:00.000Z' }), row('old')]);
    expect(conversationStartedSince('PAN-7255', Date.parse('2026-12-24T09:00:00.000Z'))).toBe('conv-new');
    expect(conversationStartedSince('PAN-7255', Date.parse('2026-12-24T11:00:00.000Z'))).toBeNull();
  });
});

describe('sessionHadTurnSince', () => {
  const store = (type: string, timestamp: number, payload: Record<string, unknown>) =>
    db.prepare('INSERT INTO events (type, timestamp, payload) VALUES (?, ?, ?)').run(type, timestamp, JSON.stringify(payload));

  beforeEach(() => {
    db = openDatabase(':memory:');
    db.exec('CREATE TABLE events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, timestamp INTEGER, payload TEXT)');
  });

  it('counts a prompt that arrived after the time, for that session only', () => {
    store('agent.message_received', 1_000, { agentId: 'conv-a', direction: 'to_agent' });
    expect(sessionHadTurnSince('conv-a', 999)).toBe(true);
    expect(sessionHadTurnSince('conv-a', 1_000)).toBe(false);
    expect(sessionHadTurnSince('conv-b', 0)).toBe(false);
  });

  it('does not count tool use of a turn that was already running, or a message the session sent', () => {
    store('agent.activity_changed', 2_000, { agentId: 'conv-a', activity: 'working', hookName: 'PreToolUse', currentTool: 'Bash' });
    store('agent.activity_changed', 2_000, { agentId: 'conv-a', activity: 'idle' });
    store('agent.message_received', 2_000, { agentId: 'conv-a', direction: 'from_agent' });
    expect(sessionHadTurnSince('conv-a', 0)).toBe(false);
  });

  it('counts a turn start that the supervisor reported, for a harness without prompt hooks', () => {
    store('agent.activity_changed', 2_000, { agentId: 'conv-codex', activity: 'working' });
    expect(sessionHadTurnSince('conv-codex', 1_000)).toBe(true);
  });
});
