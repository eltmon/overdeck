/** PAN-7201: the scope rows let an answer through for a conversation's token; the service is what refuses it. */
import { describe, expect, it } from 'vitest';

import { AGENT_TOKEN_SCOPES } from '../../../../lib/mcp/agent-token.js';
import { jsonResponse } from '../../http-helpers.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { isPersonCredential } from '../../person-credential.js';
import { failureOf } from '../../services/agent-questions.js';

describe('who may answer a question', () => {
  it('needs approve, which a conversation token holds, so the credential kind decides', () => {
    expect(requiredScopeFor('POST', '/api/questions/q-1/answer')).toBe('approve');
    expect(requiredScopeFor('POST', '/api/questions/q-1/dismiss')).toBe('approve');
    expect(AGENT_TOKEN_SCOPES.conversation).toContain('approve');
    expect(isPersonCredential({ kind: 'token', tokenId: 't', scopes: [...AGENT_TOKEN_SCOPES.conversation], agentId: 'x', agentKind: 'conversation' })).toBe(false);
    expect(isPersonCredential(null)).toBe(false);
    expect(isPersonCredential({ kind: 'root-session' })).toBe(true);
  });
});

describe('why a conversation did not take the answer', () => {
  it('is the error the message door gave, with its doubt, else its status', () => {
    expect(failureOf(jsonResponse({ error: 'Session has ended' }, { status: 422 }))).toEqual({ error: 'Session has ended', uncertain: false });
    expect(failureOf(jsonResponse({ error: 'Delivery could not be confirmed', deliveryUnknown: true }, { status: 500 }))).toEqual({ error: 'Delivery could not be confirmed', uncertain: true });
    expect(failureOf(jsonResponse({}, { status: 503 })).error).toContain('HTTP 503');
  });
});
