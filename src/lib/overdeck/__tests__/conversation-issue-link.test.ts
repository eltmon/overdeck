import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';

const emitOnlyMock = vi.fn();
vi.mock('../../../dashboard/server/event-store.js', () => ({
  getEventStore: vi.fn(() => ({ emitOnly: emitOnlyMock })),
}));

const { linkConversationIssue } = await import('../conversation-issue-link.js');
const { createConversation, getConversationByName, listConversations } = await import('../conversations.js');

let fixture: OverdeckTestDb;
beforeEach(() => { fixture = setupOverdeckTestDb(); emitOnlyMock.mockClear(); });
afterEach(() => { teardownOverdeckTestDb(fixture); });

function seed(name: string, extra: Partial<Parameters<typeof createConversation>[0]> = {}) {
  return createConversation({ name, tmuxSession: `tmux-${name}`, cwd: fixture.home, ...extra });
}
function row(name: string) {
  return fixture.raw().prepare('SELECT * FROM conversations WHERE name = ?').get<Record<string, unknown>>(name)!;
}

describe('linkConversationIssue', () => {
  it('sets issue_id in upper case and listConversations shows it; null clears it (ac1)', () => {
    seed('conv-link-ac1', { claudeSessionId: 'sess-ac1' });

    const linked = linkConversationIssue('conv-link-ac1', { issueId: ' pan-7 ' });
    expect(linked).toEqual({ status: 200, body: expect.objectContaining({ issueId: 'PAN-7' }) });
    expect(getConversationByName('conv-link-ac1')?.issueId).toBe('PAN-7');
    expect(listConversations().find((c) => c.name === 'conv-link-ac1')?.issueId).toBe('PAN-7');

    const cleared = linkConversationIssue('conv-link-ac1', { issueId: null });
    expect(cleared).toEqual({ status: 200, body: expect.objectContaining({ issueId: null }) });
    expect(getConversationByName('conv-link-ac1')?.issueId).toBeNull();
  });

  it('leaves cwd, project_key, tmux_session and conversation_files unchanged (ac2)', () => {
    seed('conv-link-ac2', { claudeSessionId: 'sess-ac2', projectKey: 'overdeck' });
    const before = row('conv-link-ac2');
    const filesBefore = fixture.raw().prepare('SELECT * FROM conversation_files').all();

    linkConversationIssue('conv-link-ac2', { issueId: 'PAN-9' });

    expect(row('conv-link-ac2')).toEqual({ ...before, issue_id: 'PAN-9' });
    expect(fixture.raw().prepare('SELECT * FROM conversation_files').all()).toEqual(filesBefore);
  });

  it('refuses a vault copy, a released row, a lane, prefixed agent rows and a row with agent state with 409, and leaves issue_id unchanged (ac3)', () => {
    seed('conv-link-vault');
    fixture.raw().prepare("UPDATE conversations SET origin = 'vault' WHERE name = 'conv-link-vault'").run();
    expect(linkConversationIssue('conv-link-vault', { issueId: 'PAN-1' })).toMatchObject({ status: 409, body: { code: 'vault-browse-copy' } });

    seed('conv-link-released');
    fixture.raw().prepare("UPDATE conversations SET released_to = 'other' WHERE name = 'conv-link-released'").run();
    expect(linkConversationIssue('conv-link-released', { issueId: 'PAN-1' })).toMatchObject({ status: 409, body: { code: 'conversation-released' } });

    seed('conv-link-root');
    seed('conv-link-lane', { parentName: 'conv-link-root', lane: { run: 'r', key: 'b', role: 'builder' } });
    expect(linkConversationIssue('conv-link-lane', { issueId: 'PAN-1' })).toMatchObject({ status: 409, body: { code: 'lane-conversation' } });

    for (const prefix of ['agent', 'planning', 'specialist', 'strike', 'inspect']) {
      const name = `${prefix}-pan-1`;
      seed(name);
      const before = row(name);
      expect(linkConversationIssue(name, { issueId: 'PAN-1' })).toMatchObject({ status: 409, body: { code: 'pipeline-conversation' } });
      expect(row(name)).toEqual(before);
    }

    seed('conv-link-agent-state');
    const before = row('conv-link-agent-state');
    const result = linkConversationIssue('conv-link-agent-state', { issueId: 'PAN-1' }, { hasAgentState: () => true });
    expect(result).toMatchObject({ status: 409, body: { code: 'pipeline-conversation' } });
    expect(row('conv-link-agent-state')).toEqual(before);
  });

  it('refuses a malformed key and a missing or non-string issueId with 400, and 404 for an unknown name (ac4)', () => {
    seed('conv-link-ac4');
    expect(linkConversationIssue('conv-link-ac4', { issueId: 'not a key' })).toEqual({ status: 400, body: { error: 'Invalid ticket key: not a key' } });
    expect(linkConversationIssue('conv-link-ac4', { issueId: 42 })).toEqual({ status: 400, body: { error: 'issueId must be a ticket key or null' } });
    expect(linkConversationIssue('conv-link-ac4', {})).toEqual({ status: 400, body: { error: 'issueId must be a ticket key or null' } });
    expect(linkConversationIssue('conv-link-does-not-exist', { issueId: 'PAN-1' })).toEqual({ status: 404, body: { error: 'Conversation not found' } });
  });

  it('emits conversation.issue-linked once on change and calls invalidateListEnrichmentCache once; a no-op does neither (ac5)', () => {
    seed('conv-link-ac5');
    const invalidate = vi.fn();

    linkConversationIssue('conv-link-ac5', { issueId: 'PAN-5' }, { invalidateListEnrichmentCache: invalidate });

    expect(emitOnlyMock).toHaveBeenCalledTimes(1);
    expect(emitOnlyMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'conversation.issue-linked',
      payload: { conversationName: 'conv-link-ac5', issueId: 'PAN-5' },
    }));
    expect(invalidate).toHaveBeenCalledTimes(1);

    emitOnlyMock.mockClear();
    invalidate.mockClear();

    linkConversationIssue('conv-link-ac5', { issueId: 'pan-5' }, { invalidateListEnrichmentCache: invalidate });

    expect(emitOnlyMock).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });
});
