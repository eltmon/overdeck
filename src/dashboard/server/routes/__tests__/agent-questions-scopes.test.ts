/** PAN-7201: the scope rows let an answer through for a conversation's token; the service is what refuses it. */
import { describe, expect, it } from 'vitest';

import { AGENT_TOKEN_SCOPES } from '../../../../lib/mcp/agent-token.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { isOperatorCredential } from '../../services/agent-questions.js';

describe('who may answer a question', () => {
  it('needs approve, which a conversation token holds, so the credential kind decides', () => {
    expect(requiredScopeFor('POST', '/api/questions/q-1/answer')).toBe('approve');
    expect(requiredScopeFor('POST', '/api/questions/q-1/dismiss')).toBe('approve');
    expect(AGENT_TOKEN_SCOPES.conversation).toContain('approve');
    expect(isOperatorCredential({ kind: 'token', tokenId: 't', scopes: [...AGENT_TOKEN_SCOPES.conversation], agentId: 'x', agentKind: 'conversation' })).toBe(false);
    expect(isOperatorCredential(null)).toBe(false);
    expect(isOperatorCredential({ kind: 'root-session' })).toBe(true);
  });
});
