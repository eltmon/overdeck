import { describe, expect, it } from 'vitest';
import {
  GATEWAY_SCOPES,
  authorizationServerMetadata,
  protectedResourceMetadata,
} from '../../../../../services/mcp-relay/src/gateway/metadata.ts';

const ORIGIN = 'https://mcp.overdeck.ai';

describe('gateway discovery metadata (PAN-6243 WI-8)', () => {
  it('builds the authorization-server body from the origin', () => {
    const body = authorizationServerMetadata(ORIGIN);
    expect(body.issuer).toBe(ORIGIN);
    expect(body.authorization_response_iss_parameter_supported).toBe(true);
    const endpoints = Object.entries(body).filter(([name]) => name.endsWith('_endpoint') || name === 'jwks_uri');
    expect(endpoints).toHaveLength(6);
    for (const [name, value] of endpoints) expect(String(value).startsWith(`${ORIGIN}/`), name).toBe(true);
    expect(body.scopes_supported).toEqual([...GATEWAY_SCOPES]);
    expect(body.code_challenge_methods_supported).toEqual(['S256']);
    expect(body).not.toHaveProperty('client_id_metadata_document_supported');
  });

  it('builds the protected-resource body from the origin', () => {
    expect(protectedResourceMetadata(ORIGIN)).toEqual({
      resource: 'https://mcp.overdeck.ai/mcp',
      authorization_servers: [ORIGIN],
      bearer_methods_supported: ['header'],
      scopes_supported: ['openid', 'email', 'read', 'message', 'operate', 'approve'],
    });
  });
});
