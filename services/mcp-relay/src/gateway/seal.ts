// PAN-6243 (G-3, G-4, G-5): values the gateway verifies with MCP_GATEWAY_KEY
// instead of storing. A client id is `odgc_<payload>.<mac>`; an access or
// refresh token is `odga_`/`odgr_<payload>.<mac>.<machine token>`, where the
// MAC also covers the machine token. `mac = b64u(HMAC-SHA256(key, typ + "|" +
// payload [+ "|" + tail]))`. Every verify function returns null on any
// problem and never throws.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { RELAY_LABEL_RE } from '../../../../packages/contracts/src/mcp-relay.ts';

export const MAX_CLIENT_ID_CHARS = 2_048;
const CLIENT_PREFIX = 'odgc_';
const TOKEN_PREFIX = { access: 'odga_', refresh: 'odgr_' } as const;
const MACHINE_TOKEN_RE = /^[A-Za-z0-9_-]{1,512}$/;
const B64U_RE = /^[A-Za-z0-9_-]+$/;
const CID_RE = /^[A-Za-z0-9_-]{22}$/;

export interface ClientRecord {
  name: string;
  redirectUris: string[];
  issuedAt: number;
}

export interface TokenClaims {
  /** Host label of the machine. */
  label: string;
  uid: string;
  em: string;
  lg: string;
  /** Machine client id. */
  mc: string;
  /** clientIdHash of the gateway client id (G-4). */
  cid: string;
  /** 1 when openid was granted (G-12). */
  oi: 0 | 1;
}

function b64u(data: Buffer | string): string {
  return Buffer.from(data).toString('base64url');
}

function mac(key: Uint8Array, typ: string, payload: string, tail?: string): string {
  const input = `${typ}|${payload}${tail === undefined ? '' : `|${tail}`}`;
  return createHmac('sha256', key).update(input).digest('base64url');
}

function macMatches(key: Uint8Array, typ: string, payload: string, presented: string, tail?: string): boolean {
  const expected = Buffer.from(mac(key, typ, payload, tail));
  const actual = Buffer.from(presented);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function parsePayload(payload: string): Record<string, unknown> | null {
  if (!B64U_RE.test(payload)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isString(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max;
}

export function sealClient(key: Uint8Array, client: ClientRecord): string {
  const payload = b64u(JSON.stringify({ v: 1, n: client.name, r: client.redirectUris, t: client.issuedAt }));
  return `${CLIENT_PREFIX}${payload}.${mac(key, 'client', payload)}`;
}

export function verifyClient(key: Uint8Array, clientId: string): ClientRecord | null {
  if (typeof clientId !== 'string' || clientId.length > MAX_CLIENT_ID_CHARS || !clientId.startsWith(CLIENT_PREFIX)) return null;
  const parts = clientId.slice(CLIENT_PREFIX.length).split('.');
  if (parts.length !== 2) return null;
  const [payload, presented] = parts as [string, string];
  if (!macMatches(key, 'client', payload, presented)) return null;
  const body = parsePayload(payload);
  if (body === null || body.v !== 1 || !isString(body.n, 1, 100)) return null;
  const { r, t } = body;
  if (!Array.isArray(r) || r.length < 1 || r.length > 5 || !r.every((uri) => typeof uri === 'string')) return null;
  if (typeof t !== 'number' || !Number.isSafeInteger(t) || t < 0) return null;
  return { name: body.n, redirectUris: [...(r as string[])], issuedAt: t };
}

/** The first 22 characters of b64u(SHA-256(clientId)) (G-4). */
export function clientIdHash(clientId: string): string {
  return createHash('sha256').update(clientId).digest('base64url').slice(0, 22);
}

/** Throws when the machine token is not 1 to 512 base64url characters (G-5); callers check it first. */
export function wrapToken(key: Uint8Array, kind: 'access' | 'refresh', claims: TokenClaims, machineToken: string): string {
  if (!MACHINE_TOKEN_RE.test(machineToken)) throw new Error('machine token must be 1 to 512 base64url characters');
  const payload = b64u(
    JSON.stringify({ v: 1, label: claims.label, uid: claims.uid, em: claims.em, lg: claims.lg, mc: claims.mc, cid: claims.cid, oi: claims.oi }),
  );
  return `${TOKEN_PREFIX[kind]}${payload}.${mac(key, kind, payload, machineToken)}.${machineToken}`;
}

export function unwrapToken(
  key: Uint8Array,
  kind: 'access' | 'refresh',
  token: string,
): { claims: TokenClaims; machineToken: string } | null {
  const prefix = TOKEN_PREFIX[kind];
  if (typeof token !== 'string' || !token.startsWith(prefix)) return null;
  const parts = token.slice(prefix.length).split('.');
  if (parts.length !== 3) return null;
  const [payload, presented, machineToken] = parts as [string, string, string];
  if (!MACHINE_TOKEN_RE.test(machineToken)) return null;
  if (!macMatches(key, kind, payload, presented, machineToken)) return null;
  const body = parsePayload(payload);
  if (body === null || body.v !== 1) return null;
  const { label, uid, em, lg, mc, cid, oi } = body;
  if (typeof label !== 'string' || !RELAY_LABEL_RE.test(label)) return null;
  if (!isString(uid, 1, 128) || !isString(em, 3, 254) || !em.includes('@') || !isString(lg, 0, 64)) return null;
  if (!isString(mc, 1, 128) || typeof cid !== 'string' || !CID_RE.test(cid) || (oi !== 0 && oi !== 1)) return null;
  return { claims: { label, uid, em, lg, mc, cid, oi }, machineToken };
}
