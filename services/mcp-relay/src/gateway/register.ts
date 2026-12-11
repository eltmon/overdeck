// PAN-6243 WI-15 (FR-2): dynamic client registration (RFC 7591) at the
// gateway. The rules are the machine's (validateRegistration in
// src/lib/mcp/oauth-flow.ts); nothing is stored: the client id is the sealed
// registration itself (seal.ts), so any relay instance can verify it.

import { type GatewayHandler, oauthError, readBody, sendJson } from './context.ts';
import { redirectUriProblem } from './redirect-uris.ts';
import { MAX_CLIENT_ID_CHARS, sealClient } from './seal.ts';

const MAX_REGISTRATION_BYTES = 16_384;
const MAX_REDIRECT_URIS = 5;
const MAX_CLIENT_NAME = 100;
const DEFAULT_CLIENT_NAME = 'Unnamed MCP client';

type Registration =
  | { ok: true; name: string; redirectUris: string[] }
  | { ok: false; error: 'invalid_redirect_uri' | 'invalid_client_metadata'; description: string };

function isSubsetOf(value: unknown, allowed: readonly string[]): boolean {
  return value === undefined || (Array.isArray(value) && value.every((entry) => typeof entry === 'string' && allowed.includes(entry)));
}

function validateRegistration(body: unknown): Registration {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, error: 'invalid_client_metadata', description: 'the body must be a JSON object' };
  }
  const b = body as Record<string, unknown>;
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
    return { ok: false, error: 'invalid_redirect_uri', description: `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URIs` };
  }
  for (const uri of uris) {
    const problem = redirectUriProblem(uri);
    if (problem !== null) return { ok: false, error: 'invalid_redirect_uri', description: problem };
  }
  let name = DEFAULT_CLIENT_NAME;
  if (b.client_name !== undefined) {
    const trimmed = typeof b.client_name === 'string' ? b.client_name.trim() : '';
    if (trimmed === '' || trimmed.length > MAX_CLIENT_NAME) {
      return { ok: false, error: 'invalid_client_metadata', description: `client_name must be 1 to ${MAX_CLIENT_NAME} characters` };
    }
    name = trimmed;
  }
  if (b.token_endpoint_auth_method !== undefined && b.token_endpoint_auth_method !== 'none') {
    return { ok: false, error: 'invalid_client_metadata', description: 'token_endpoint_auth_method must be none' };
  }
  if (!isSubsetOf(b.grant_types, ['authorization_code', 'refresh_token'])) {
    return { ok: false, error: 'invalid_client_metadata', description: 'grant_types may list only authorization_code and refresh_token' };
  }
  if (!isSubsetOf(b.response_types, ['code'])) {
    return { ok: false, error: 'invalid_client_metadata', description: 'response_types may list only code' };
  }
  return { ok: true, name, redirectUris: uris as string[] };
}

function isJson(contentType: string | undefined): boolean {
  return (contentType ?? '').split(';')[0]!.trim().toLowerCase() === 'application/json';
}

export const register: GatewayHandler = async (r) => {
  const refuse = (error: string, description: string) => {
    r.note({ outcome: error });
    sendJson(r, 400, oauthError(error, description));
  };
  if (!isJson(r.req.headers['content-type'])) return refuse('invalid_client_metadata', 'the body must be application/json');
  const raw = await readBody(r.req, MAX_REGISTRATION_BYTES);
  if (raw === 'too_large') return refuse('invalid_client_metadata', 'the client metadata is too large');
  r.note({ bytesIn: raw.length });
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return refuse('invalid_client_metadata', 'the body must be a JSON object');
  }
  const registration = validateRegistration(parsed);
  if (!registration.ok) return refuse(registration.error, registration.description);
  const issuedAt = Math.floor(r.deps.scheduler.now() / 1000);
  const clientId = sealClient(r.deps.key, { name: registration.name, redirectUris: registration.redirectUris, issuedAt });
  if (clientId.length > MAX_CLIENT_ID_CHARS) return refuse('invalid_client_metadata', 'the client metadata is too large');
  r.note({ outcome: 'ok' });
  sendJson(r, 201, {
    client_id: clientId,
    client_id_issued_at: issuedAt,
    client_name: registration.name,
    redirect_uris: registration.redirectUris,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  });
};
