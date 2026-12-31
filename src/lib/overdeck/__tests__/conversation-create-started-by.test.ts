/**
 * PAN-5849 WI-4: handleConversationCreate forwards the request's start origin
 * to createConversation, and passes none when the caller gave none.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createConversation: vi.fn((opts: Record<string, unknown>) => ({
    id: 1,
    status: 'active',
    createdAt: new Date().toISOString(),
    ...opts,
  })),
  emitOnly: vi.fn(),
}));

vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  listProjectsAsync: async () => [],
}));

// PAN-8169: create stores the row and its first message through this module.
vi.mock('../kept-start.js', () => ({
  createKeptConversation: mocks.createConversation,
  wakeKeptStart: vi.fn(),
}));

vi.mock('../conversations.js', () => ({
  listConversations: vi.fn(() => []),
  getConversationByName: vi.fn(() => null),
  createConversation: mocks.createConversation,
  markConversationEnded: vi.fn(),
  markConversationActive: vi.fn(),
  updateLastAttached: vi.fn(),
  setConversationModel: vi.fn(),
  setConversationHarness: vi.fn(),
  backfillConversationModel: vi.fn(),
  archiveConversation: vi.fn(),
  removeFavorite: vi.fn(),
  updateSpawnError: vi.fn(),
  hasOtherActiveConversationOnTmuxSession: vi.fn(() => false),
}));

vi.mock('../../../dashboard/server/event-store.js', () => ({
  getEventStore: vi.fn(() => ({ emitOnly: mocks.emitOnly })),
}));

vi.mock('../../harness-binary.js', () => ({
  prepareHarnessLaunch: vi.fn().mockRejectedValue(new Error('stop background spawn')),
}));

vi.mock('../../harness-resolve.js', () => ({
  resolveHarness: vi.fn(() => 'claude-code'),
  HarnessResolutionError: class HarnessResolutionError extends Error {},
}));

import { handleConversationCreate } from '../conversation-runtime.js';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('handleConversationCreate start origin (PAN-5849)', () => {
  it('forwards deps.startOrigin to createConversation', async () => {
    await handleConversationCreate(
      { model: 'claude-opus-5' },
      { generateAiTitle: vi.fn().mockResolvedValue(undefined), startOrigin: { startedBy: 'operator' } },
    );
    expect(mocks.createConversation.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ startOrigin: { startedBy: 'operator' } }));
  });

  it('passes no startOrigin key when the caller gave none', async () => {
    await handleConversationCreate(
      { model: 'claude-opus-5' },
      { generateAiTitle: vi.fn().mockResolvedValue(undefined) },
    );
    expect(mocks.createConversation).toHaveBeenCalledTimes(1);
    expect(mocks.createConversation.mock.calls[0]?.[0]).not.toHaveProperty('startOrigin');
  });
});
