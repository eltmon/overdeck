/**
 * PAN-4918 D-14: archiving a conversation drops the owner's shared-list build
 * cache, so a linked viewer's next list fetch no longer lists the row.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_HOME = join(tmpdir(), `archive-shared-list-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = TEST_HOME;

const { invalidateSharedConversations } = vi.hoisted(() => ({ invalidateSharedConversations: vi.fn() }));
vi.mock('../../anywhere/shared-conversations.js', () => ({ invalidateSharedConversations }));
vi.mock('../companion-terminal/index.js', () => ({ closeCompanionTerminalForOwner: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../dashboard/server/services/conversation-attachments.js', () => ({
  cleanupConversationAttachments: vi.fn().mockResolvedValue(undefined),
  cleanupUnreferencedConversationAttachments: vi.fn().mockResolvedValue(undefined),
}));

const { closeOverdeckDatabase } = await import('../infra.js');
const { createConversation } = await import('../conversations.js');
const { archiveConversationByName } = await import('../conversation-archive.js');

const CWD = join(TEST_HOME, 'projects', 'fixture');

function archiveDeps() {
  return {
    stopConversationRuntime: vi.fn().mockResolvedValue(undefined),
    invalidateFavoritesCache: vi.fn(),
    cleanupConversationAttachments: vi.fn().mockResolvedValue(undefined),
  };
}

beforeAll(() => {
  mkdirSync(CWD, { recursive: true });
});

afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  delete process.env.OVERDECK_HOME;
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('archiveConversationByName shared-list cache (PAN-4918 D-14)', () => {
  it('drops the shared-list cache once after a successful archive', async () => {
    const conv = createConversation({ name: 'shared-arc-a', tmuxSession: 'conv-shared-arc-a', cwd: CWD, harness: 'claude-code' });

    const result = await archiveConversationByName(conv.name, archiveDeps());

    expect(result.body).toEqual({ success: true });
    expect(invalidateSharedConversations).toHaveBeenCalledTimes(1);
  });

  it('leaves the cache alone when the conversation is unknown', async () => {
    const result = await archiveConversationByName('no-such-conversation', archiveDeps());

    expect(result.status).toBe(404);
    expect(invalidateSharedConversations).not.toHaveBeenCalled();
  });
});
