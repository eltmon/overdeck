import { createPublicKey, verify } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadIdTokenSigner } from '../../../../../services/mcp-relay/src/gateway/id-token.ts';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mcp-relay-id-token-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('id_token signer (PAN-6243 WI-10)', () => {
  it('creates the key once, 0600 in a 0700 directory, and reuses it', async () => {
    const path = join(dir, 'gateway', 'id-token-key.pem');
    const first = await loadIdTokenSigner(path);
    const second = await loadIdTokenSigner(path);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'gateway'))).mode & 0o777).toBe(0o700);
    const kid = first.jwks().keys[0]!.kid;
    expect(kid).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second.jwks().keys[0]!.kid).toBe(kid);
  });

  it('signs an ES256 JWT that verifies against the published JWKS key', async () => {
    const signer = await loadIdTokenSigner(join(dir, 'gateway', 'id-token-key.pem'));
    const jwk = signer.jwks().keys[0]!;
    expect(jwk).toMatchObject({ kty: 'EC', crv: 'P-256', use: 'sig', alg: 'ES256' });
    const token = signer.sign({ iss: 'https://mcp.overdeck.ai', sub: 'user-1', aud: 'odgc_x' });
    const [header, payload, signature] = token.split('.') as [string, string, string];
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'ES256', typ: 'JWT', kid: jwk.kid });
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toEqual({ iss: 'https://mcp.overdeck.ai', sub: 'user-1', aud: 'odgc_x' });
    const publicKey = createPublicKey({ key: jwk, format: 'jwk' });
    const ok = verify('sha256', Buffer.from(`${header}.${payload}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
    expect(ok).toBe(true);
  });
});
