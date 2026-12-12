import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveClaudeSessionFile: vi.fn(),
  summarizeConversationActivity: vi.fn(),
}));

vi.mock('../conversation-bridge.js', () => ({ resolveClaudeSessionFile: mocks.resolveClaudeSessionFile }));
vi.mock('../../services/conversation/activity-summary.js', () => ({
  summarizeConversationActivity: mocks.summarizeConversationActivity,
}));

import { productionSubmitQueueDeps } from '../submit-queue.js';

describe('productionSubmitQueueDeps activity (PAN-6479)', () => {
  beforeEach(() => {
    mocks.resolveClaudeSessionFile.mockReset();
    mocks.summarizeConversationActivity.mockReset();
  });

  it('returns the summary lastMessageId for a Claude transcript', async () => {
    mocks.resolveClaudeSessionFile.mockResolvedValue('/sessions/conv.jsonl');
    mocks.summarizeConversationActivity.mockResolvedValue({
      lastMessageId: 'msg-42',
      messageCount: 7,
      streaming: false,
      isWorking: true,
      turnEnded: false,
      currentTool: null,
    });

    const result = await productionSubmitQueueDeps('conv').activity();

    expect(mocks.summarizeConversationActivity).toHaveBeenCalledWith('/sessions/conv.jsonl', { harness: 'claude-code' });
    expect(result).toEqual({ working: true, lastMessageId: 'msg-42' });
  });

  it('returns a null lastMessageId when the summary saw no message', async () => {
    mocks.resolveClaudeSessionFile.mockResolvedValue('/sessions/conv.jsonl');
    mocks.summarizeConversationActivity.mockResolvedValue({
      lastMessageId: null,
      messageCount: 0,
      streaming: false,
      isWorking: false,
      turnEnded: true,
      currentTool: null,
    });

    expect(await productionSubmitQueueDeps('conv').activity()).toEqual({ working: false, lastMessageId: null });
  });
});
