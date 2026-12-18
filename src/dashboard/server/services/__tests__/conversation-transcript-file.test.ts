/** PAN-6558 D5: the stream resolver reads the same Claude file a reload reads. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  stat: vi.fn(),
  findById: vi.fn(),
  sessionId: vi.fn(),
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  stat: mocks.stat,
}));
vi.mock('../../../../lib/overdeck/claude-session-file-search.js', () => ({
  findClaudeSessionFileById: mocks.findById,
}));
vi.mock('../../../../lib/overdeck/conversation-claude-session.js', () => ({
  resolveConversationClaudeSessionId: mocks.sessionId,
}));

const { resolveConversationTranscriptFile } = await import('../conversation-session-follow.js');
const { sessionFilePath } = await import('../../../../lib/runtimes/storage/claude-code.js');
const { subagentTranscriptPath } = await import('../conversation/subagents.js');
import type { LegacyConversation } from '../../../../lib/overdeck/conversations.js';

const SESSION_ID = '11111111-2222-3333-4444-555555555555';
const conv = { name: 'conv-parity', cwd: '/home/dev/Projects/stale-cwd' } as LegacyConversation;
const computed = sessionFilePath(conv.cwd, SESSION_ID);
const elsewhere = `/other/${SESSION_ID}.jsonl`;
const enoent = () => Object.assign(new Error('missing'), { code: 'ENOENT' });

describe('resolveConversationTranscriptFile resolver parity (PAN-6558)', () => {
  beforeEach(() => {
    mocks.stat.mockReset();
    mocks.findById.mockReset();
    mocks.sessionId.mockReset();
    mocks.sessionId.mockResolvedValue(SESSION_ID);
  });

  it('returns the computed path when it exists and never searches by id', async () => {
    mocks.stat.mockResolvedValue({ size: 1 });

    expect(await resolveConversationTranscriptFile(conv)).toBe(computed);
    expect(mocks.stat).toHaveBeenCalledWith(computed);
    expect(mocks.findById).not.toHaveBeenCalled();
  });

  it('returns the by-id file when the computed path is missing', async () => {
    mocks.stat.mockRejectedValue(enoent());
    mocks.findById.mockResolvedValue(elsewhere);

    expect(await resolveConversationTranscriptFile(conv)).toBe(elsewhere);
    expect(mocks.findById).toHaveBeenCalledWith(SESSION_ID);
  });

  it('falls back to the computed path when both lookups miss', async () => {
    mocks.stat.mockRejectedValue(enoent());
    mocks.findById.mockResolvedValue(null);

    expect(await resolveConversationTranscriptFile(conv)).toBe(computed);
  });

  it('returns the subagent transcript under the found parent file when agentId is set', async () => {
    mocks.stat.mockRejectedValue(enoent());
    mocks.findById.mockResolvedValue(elsewhere);

    const expected = subagentTranscriptPath(elsewhere, 'agent-abc123');
    expect(expected).not.toBeNull();
    expect(await resolveConversationTranscriptFile(conv, 'agent-abc123')).toBe(expected);
  });
});
