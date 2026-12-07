import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  type TokenClaims,
  clientIdHash,
  sealClient,
  unwrapToken,
  verifyClient,
  wrapToken,
} from '../../../../../services/mcp-relay/src/gateway/seal.ts';

const key = new Uint8Array(randomBytes(32));
const otherKey = new Uint8Array(randomBytes(32));
const client = { name: 'ChatGPT', redirectUris: ['https://chatgpt.com/connector_platform_oauth_redirect'], issuedAt: 1_765_000_000 };
const clientId = sealClient(key, client);
const claims: TokenClaims = {
  label: 'abcdefghijk2',
  uid: 'user-1',
  em: 'tester@example.test',
  lg: 'tester',
  mc: 'odc_machineclient',
  cid: clientIdHash(clientId),
  oi: 1,
};
const machineAccess = `odk_${randomBytes(24).toString('base64url')}`;
const machineRefresh = `odr_${randomBytes(24).toString('base64url')}`;

/** Every single-character change at position `i`, to a character that keeps the value's alphabet. */
function flipAt(value: string, i: number): string {
  const c = value[i]!;
  const replacement = c === 'A' ? 'B' : 'A';
  return value.slice(0, i) + replacement + value.slice(i + 1);
}

describe('gateway seal (PAN-6243 WI-5)', () => {
  it('round-trips a client id, an access token and a refresh token', () => {
    expect(clientId.startsWith('odgc_')).toBe(true);
    expect(verifyClient(key, clientId)).toEqual(client);
    const access = wrapToken(key, 'access', claims, machineAccess);
    const refresh = wrapToken(key, 'refresh', claims, machineRefresh);
    expect(access.startsWith('odga_')).toBe(true);
    expect(refresh.startsWith('odgr_')).toBe(true);
    expect(unwrapToken(key, 'access', access)).toEqual({ claims, machineToken: machineAccess });
    expect(unwrapToken(key, 'refresh', refresh)).toEqual({ claims, machineToken: machineRefresh });
    expect(clientIdHash(clientId)).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it('refuses a flipped character anywhere after the prefix, and another key', () => {
    const access = wrapToken(key, 'access', claims, machineAccess);
    for (let i = 'odga_'.length; i < access.length; i++) {
      if (access[i] === '.') continue;
      expect(unwrapToken(key, 'access', flipAt(access, i)), `position ${i}`).toBeNull();
    }
    for (let i = 'odgc_'.length; i < clientId.length; i++) {
      if (clientId[i] === '.') continue;
      expect(verifyClient(key, flipAt(clientId, i)), `position ${i}`).toBeNull();
    }
    expect(unwrapToken(otherKey, 'access', access)).toBeNull();
    expect(verifyClient(otherKey, clientId)).toBeNull();
  });

  it('keeps access tokens, refresh tokens and client ids apart', () => {
    const access = wrapToken(key, 'access', claims, machineAccess);
    const refresh = wrapToken(key, 'refresh', claims, machineRefresh);
    expect(unwrapToken(key, 'refresh', access)).toBeNull();
    expect(unwrapToken(key, 'access', refresh)).toBeNull();
    // Same payload and MAC under the other prefix still fails: the MAC covers the type.
    expect(unwrapToken(key, 'refresh', `odgr_${access.slice('odga_'.length)}`)).toBeNull();
    expect(unwrapToken(key, 'access', clientId)).toBeNull();
    expect(verifyClient(key, access)).toBeNull();
  });

  it('refuses a machine token containing a dot', () => {
    expect(() => wrapToken(key, 'access', claims, 'odk_part.two')).toThrow();
    const access = wrapToken(key, 'access', claims, machineAccess);
    expect(unwrapToken(key, 'access', `${access}.extra`)).toBeNull();
  });

  it('returns null for malformed base64 or JSON without throwing', () => {
    expect(verifyClient(key, 'odgc_!!!.abc')).toBeNull();
    expect(verifyClient(key, 'odgc_')).toBeNull();
    expect(unwrapToken(key, 'access', 'odga_..')).toBeNull();
    const notJson = Buffer.from('not json').toString('base64url');
    // A correctly MACed payload that is not JSON still fails closed.
    const forged = `odgc_${notJson}.${createHmac('sha256', key).update(`client|${notJson}`).digest('base64url')}`;
    expect(verifyClient(key, forged)).toBeNull();
    const badShape = Buffer.from(JSON.stringify({ v: 1, n: '', r: [], t: -1 })).toString('base64url');
    expect(verifyClient(key, `odgc_${badShape}.${createHmac('sha256', key).update(`client|${badShape}`).digest('base64url')}`)).toBeNull();
    expect(verifyClient(key, 'x'.repeat(3_000))).toBeNull();
  });
});
