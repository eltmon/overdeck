/** PAN-7886: a message to a conversation on a machine of somebody else waits there, which is no failure. */
import { afterEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast }));
const requestMessage = vi.hoisted(() => vi.fn());
vi.mock('../messageRequest', () => ({ requestMessage }));

import { MessageSendError, sendConversationMessage } from '../composerSend';

afterEach(() => { vi.clearAllMocks(); });

describe('sendConversationMessage', () => {
  it('counts a message that waits as sent, and says that it waits', async () => {
    requestMessage.mockResolvedValue({ status: 202, body: JSON.stringify({ waiting: true, message: "Your message waits for ed's approval." }) });
    await expect(sendConversationMessage('@desk/lead', 'hi')).resolves.toBeNull();
    expect(toast).toHaveBeenCalledExactlyOnceWith("Your message waits for ed's approval.");
  });

  it('shows nothing for a message that was delivered', async () => {
    requestMessage.mockResolvedValue({ status: 200, body: JSON.stringify({ success: true, message: 'x' }) });
    await expect(sendConversationMessage('lead', 'hi')).resolves.toBeNull();
    expect(toast).not.toHaveBeenCalled();
  });

  it('fails when too many wait', async () => {
    requestMessage.mockResolvedValue({ status: 429, body: JSON.stringify({ error: 'You have 5 messages waiting for ed.' }) });
    const failure = await sendConversationMessage('@desk/lead', 'hi').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MessageSendError);
    expect(failure).toMatchObject({ status: 429, reason: 'You have 5 messages waiting for ed.', retryable: true });
    expect(toast).not.toHaveBeenCalled();
  });
});
