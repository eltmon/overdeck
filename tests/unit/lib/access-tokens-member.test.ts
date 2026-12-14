/**
 * PAN-630 member-record: a teammate's `member` record in the access-token
 * registry — the memberUserId, memberLogin and orgId binding (required on
 * kind: 'member', forbidden on every other kind), the empty scope set, the
 * create-time guards, and the corrupt-file checks (fail closed, D-20).
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Registry = typeof import('../../../src/lib/access-tokens.js');

let registry: Registry;
let home: string;
const originalHome = process.env.OVERDECK_HOME;
const HASH = 'a'.repeat(64);
const USER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const ORG_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

async function freshModule(): Promise<Registry> {
  vi.resetModules();
  return import('../../../src/lib/access-tokens.js');
}

async function writeRegistryFile(tokens: unknown[]): Promise<void> {
  await writeFile(join(home, 'access-tokens.json'), JSON.stringify({ v: 1, tokens }), { mode: 0o600 });
}

function baseRecord(overrides: Record<string, unknown>): Record<string, unknown> {
  return { id: 'r1', name: 'x', scopes: [], tokenHash: HASH, createdAt: '2026-12-01T00:00:00.000Z', lastUsedAt: null, ...overrides };
}

const memberFields = { memberUserId: USER_ID, memberLogin: 'octo-teammate', orgId: ORG_ID };
const memberInput = { name: 'teammate:octo-teammate', kind: 'member' as const, scopes: [], ...memberFields };

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-630-tokens-'));
  process.env.OVERDECK_HOME = home;
  registry = await freshModule();
});

afterEach(async () => {
  await registry._settleAccessTokenWritesForTests();
  registry._resetAccessTokensForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('member records in the access-token registry (PAN-630)', () => {
  it('writes a member record with no scopes whose binding reads back and verifies', async () => {
    const { token, record } = await registry.createAccessToken(memberInput);
    expect(token).toMatch(/^odk_[0-9a-f]{64}$/);
    const stored = (await registry.listAccessTokens()).find((r) => r.id === record.id);
    expect(stored).toMatchObject({ kind: 'member', scopes: [], ...memberFields });
    const verified = registry.verifyAccessToken(token);
    expect(verified.ok && verified.record.kind).toBe('member');
    expect(registry.listActiveRecordsOfKind('member').map((r) => r.id)).toEqual([record.id]);
  });

  it('refuses a member token that names any scope', async () => {
    await expect(registry.createAccessToken({ ...memberInput, scopes: ['read:state'] })).rejects.toThrow(/carries no scopes/);
    await expect(registry.createAccessToken({ ...memberInput, scopes: ['admin'] })).rejects.toThrow(/carries no scopes/);
  });

  it('refuses a member token with a missing or malformed binding field', async () => {
    await expect(registry.createAccessToken({ ...memberInput, orgId: undefined })).rejects.toThrow(/needs memberUserId/);
    await expect(registry.createAccessToken({ ...memberInput, memberUserId: 'not-a-uuid' })).rejects.toThrow(/needs memberUserId/);
    await expect(registry.createAccessToken({ ...memberInput, memberLogin: '' })).rejects.toThrow(/needs memberUserId/);
    await expect(registry.createAccessToken({ ...memberInput, memberLogin: 'x'.repeat(101) })).rejects.toThrow(/needs memberUserId/);
  });

  it('refuses a member token that also carries another kind\'s field', async () => {
    await expect(registry.createAccessToken({ ...memberInput, clientId: USER_ID })).rejects.toThrow(/takes only memberUserId/);
    await expect(registry.createAccessToken({ ...memberInput, agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' })).rejects.toThrow(/takes only memberUserId/);
  });

  it('refuses the member fields on every other kind', async () => {
    await expect(registry.createAccessToken({ name: 't', kind: 'token', scopes: ['tell'], memberUserId: USER_ID })).rejects.toThrow(/belong to kind: member only/);
    await expect(registry.createAccessToken({ name: 'd', kind: 'device', scopes: ['admin'], orgId: ORG_ID })).rejects.toThrow(/belong to kind: member only/);
  });

  it('reads a valid member record without reporting the file corrupt', async () => {
    await writeRegistryFile([baseRecord({ kind: 'member', ...memberFields })]);
    expect(await registry.listAccessTokens()).toHaveLength(1);
  });

  // AC member-record.ac1: a member record without orgId, or a token record with memberUserId, is corrupt.
  it.each([
    ['a member record missing orgId', { kind: 'member', memberUserId: USER_ID, memberLogin: 'octo' }],
    ['a member record with a non-UUID memberUserId', { kind: 'member', ...memberFields, memberUserId: 'nope' }],
    ['a member record with an empty memberLogin', { kind: 'member', ...memberFields, memberLogin: '' }],
    ['a member record carrying a scope', { kind: 'member', ...memberFields, scopes: ['read:state'] }],
    ['a member record carrying a clientId', { kind: 'member', ...memberFields, clientId: USER_ID }],
    ['a token record carrying memberUserId', { kind: 'token', scopes: ['tell'], memberUserId: USER_ID }],
    ['a device record carrying orgId', { kind: 'device', scopes: ['admin'], orgId: ORG_ID }],
    ['a machine record carrying memberLogin', { kind: 'machine', scopes: ['tell'], machineKey: 'b'.repeat(64), environmentId: 'env', access: 'operator', memberLogin: 'octo' }],
  ])('reports the file corrupt for %s and verifies zero tokens', async (_label, record) => {
    const { token } = await registry.createAccessToken(memberInput);
    await writeRegistryFile([baseRecord({ id: 'bad', ...record })]);
    await expect(registry.listAccessTokens()).rejects.toThrow(/unexpected shape/);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(registry.refreshAccessTokens()).rejects.toThrow(/unexpected shape/);
    errors.mockRestore();
    expect(registry.verifyAccessToken(token)).toEqual({ ok: false });
  });
});
