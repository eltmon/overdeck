/**
 * PAN-6467: the subscribeConversationMessages handler logs one line per call,
 * before any lookup, so a subscribe that never reaches a transcript parse
 * still shows in the server log. The handler calls this formatter as its first
 * statement, on every branch (discovering, synthetic agent, harness, Claude).
 */
import { describe, expect, it } from 'vitest';

import { formatConversationSubscribeLog } from '../ws-rpc.js';

describe('formatConversationSubscribeLog (PAN-6467)', () => {
  it('logs conversation, agentId=- and resume=yes for a main-transcript resume', () => {
    expect(formatConversationSubscribeLog({ conversationName: 'c1', resume: { afterSequence: 1, openIds: [], transcript: '1:2' } }))
      .toBe('[ws-rpc] subscribeConversationMessages invoked conversation=c1 agentId=- resume=yes');
  });

  it('logs the agent id and resume=no for a subagent subscribe without a resume', () => {
    expect(formatConversationSubscribeLog({ conversationName: 'c2', agentId: 'a1' }))
      .toBe('[ws-rpc] subscribeConversationMessages invoked conversation=c2 agentId=a1 resume=no');
  });
});
