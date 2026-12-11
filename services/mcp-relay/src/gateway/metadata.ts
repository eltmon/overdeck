// PAN-6243 WI-8 (FR-2, FR-12): the OAuth and OpenID discovery bodies, pure
// functions of the gateway origin. The same authorization-server body answers
// /.well-known/oauth-authorization-server and /.well-known/openid-configuration.
// Client ID Metadata Documents are not advertised.

export const GATEWAY_SCOPES = ['openid', 'email', 'read', 'message', 'operate', 'approve'] as const;

export function protectedResourceMetadata(origin: string) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    bearer_methods_supported: ['header'],
    scopes_supported: [...GATEWAY_SCOPES],
  };
}

export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    userinfo_endpoint: `${origin}/oauth/userinfo`,
    jwks_uri: `${origin}/oauth/jwks`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...GATEWAY_SCOPES],
    authorization_response_iss_parameter_supported: true,
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['ES256'],
    claims_supported: ['sub', 'email', 'email_verified', 'preferred_username'],
  };
}
