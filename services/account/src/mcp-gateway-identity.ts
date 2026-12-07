/**
 * POST /v1/mcp-gateway/identity: the mcp.overdeck.ai gateway redeems a gateway code (PAN-6242; PRD PAN-6240 D-10).
 *
 * The relay authenticates with the shared MCP_GATEWAY_SECRET as a bearer, checked in constant time before anything
 * else, so a caller without the secret cannot use up codes. The code row is deleted first (single use, A-6), then
 * its expiry, return address and PKCE S256 verifier are checked, and the account is re-checked against the allowlist.
 * The answer is the account id, GitHub login and email. No device row and no device token are created.
 */
import { s256Challenge, sha256Hex, timingSafeEqualStrings } from './crypto.ts';
import type { Handler } from './env.ts';
import { isAllowed } from './grants.ts';
import { json, readForm } from './http.ts';
import { NOT_CONFIGURED, parseMcpGatewayConfig } from './mcp-gateway.ts';
import { CODE_VERIFIER_RE } from './pkce.ts';

interface GatewayCodeRow {
  code_hash: string;
  user_id: string;
  github_login: string;
  email: string;
  code_challenge: string;
  redirect_uri: string;
  expires_at: number;
}

const BEARER_RE = /^Bearer\s+(.+)$/i;

/** POST /v1/mcp-gateway/identity */
export const redeem: Handler = async (req, rc) => {
  const config = parseMcpGatewayConfig(rc.env);
  if (!config) return json(NOT_CONFIGURED, 503);

  const match = BEARER_RE.exec(req.headers.get('Authorization') ?? '');
  if (!match || !(await timingSafeEqualStrings(match[1]!.trim(), config.secret))) {
    return json({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
  }

  const form = await readForm(req);
  if (!form) return json({ error: 'invalid_request' }, 400);
  const code = form.get('code') ?? '';
  if (code === '') return json({ error: 'invalid_request' }, 400);

  const row = await rc.env.DB.prepare('DELETE FROM gateway_codes WHERE code_hash = ? RETURNING *').bind(await sha256Hex(code)).first<GatewayCodeRow>();
  const verifier = form.get('code_verifier') ?? '';
  if (
    !row ||
    row.expires_at <= rc.deps.now() ||
    row.redirect_uri !== (form.get('redirect_uri') ?? '') ||
    !CODE_VERIFIER_RE.test(verifier) ||
    (await s256Challenge(verifier)) !== row.code_challenge
  ) {
    return json({ error: 'invalid_grant' }, 400);
  }

  const user = await rc.env.DB.prepare('SELECT github_id, deleted_at FROM users WHERE user_id = ?')
    .bind(row.user_id)
    .first<{ github_id: number; deleted_at: number | null }>();
  if (!user || user.deleted_at !== null || !(await isAllowed(rc, user.github_id))) return json({ error: 'access_denied' }, 400);

  return json({ userId: row.user_id, githubLogin: row.github_login, email: row.email, emailVerified: true }, 200);
};
