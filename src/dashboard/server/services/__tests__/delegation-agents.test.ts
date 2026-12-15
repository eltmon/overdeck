import { describe, expect, it, vi } from 'vitest';

import { deliverOnce, type MessageAgent } from '../delegation-agents.js';

const OPTS = { caller: 'github-reply', dedupKey: 'github:comment:1' };
const outcome = (fields: Partial<Awaited<ReturnType<MessageAgent>>>) => fields as Awaited<ReturnType<MessageAgent>>;

describe('deliverOnce', () => {
  it('sends once more without a key when the transport cannot enforce one', async () => {
    const onUnkeyedRetry = vi.fn();
    const messageAgent = vi
      .fn<MessageAgent>()
      .mockRejectedValueOnce(new Error('this pane cannot enforce a dedup key'))
      .mockResolvedValueOnce(outcome({ delivered: true }));
    await expect(deliverOnce(messageAgent, 'agent-web-42', 'hi', { ...OPTS, onUnkeyedRetry })).resolves.toBe('sent');
    expect(messageAgent.mock.calls).toEqual([
      ['agent-web-42', 'hi', 'github-reply', { dedupKey: 'github:comment:1' }],
      ['agent-web-42', 'hi', 'github-reply', {}],
    ]);
    expect(onUnkeyedRetry).toHaveBeenCalledTimes(1);
  });

  it('does not retry any other failure', async () => {
    const messageAgent = vi.fn<MessageAgent>().mockRejectedValue(new Error('no pane'));
    await expect(deliverOnce(messageAgent, 'agent-web-42', 'hi', OPTS)).resolves.toBe('failed');
    expect(messageAgent).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ delivered: true }, 'sent'],
    [{ delivered: false, queuedToMail: true }, 'saved'],
    [{ delivered: false }, 'failed'],
    [{ delivered: true, landedInSubagent: true }, 'failed'],
  ] as const)('reads %j as %s', async (fields, expected) => {
    const messageAgent = vi.fn<MessageAgent>().mockResolvedValue(outcome(fields as Partial<Awaited<ReturnType<MessageAgent>>>));
    await expect(deliverOnce(messageAgent, 'agent-web-42', 'hi', OPTS)).resolves.toBe(expected);
  });
});
