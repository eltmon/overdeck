/**
 * PAN-6468 WI-9 (D12): the Antigravity `resolveCredential` hook writes the launch-credential
 * record when the host passes an `agentId`, and writes nothing without one.
 */
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => ({
  resolveAntigravityCredential: vi.fn(),
}));

vi.mock('../../antigravity-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../antigravity-auth.js')>()),
  resolveAntigravityCredential: fakes.resolveAntigravityCredential,
}));

import { readAntigravityLaunchCredential, type AntigravityCredential } from '../../antigravity-auth.js';
import { resolveAcpProviderSupport } from '../providers.js';

const API_KEY_WITH_FALLBACK: AntigravityCredential = {
  method: 'gemini-api-key',
  env: { GEMINI_API_KEY: 'test-gemini-key' },
  source: 'settings',
  fallback: { reason: 'keyring-unavailable' },
};

let overdeckHome: string;
let previousOverdeckHome: string | undefined;

beforeAll(async () => {
  previousOverdeckHome = process.env.OVERDECK_HOME;
  overdeckHome = await mkdtemp(join(tmpdir(), 'pan-6468-providers-antigravity-'));
  process.env.OVERDECK_HOME = overdeckHome;
});

afterAll(async () => {
  if (previousOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousOverdeckHome;
  await rm(overdeckHome, { recursive: true, force: true });
});

beforeEach(() => {
  fakes.resolveAntigravityCredential.mockReset();
  fakes.resolveAntigravityCredential.mockResolvedValue(API_KEY_WITH_FALLBACK);
});

afterEach(async () => {
  await rm(join(overdeckHome, 'agents'), { recursive: true, force: true });
});

describe('Antigravity resolveCredential writes the launch record (PAN-6468 D12, ac3)', () => {
  it('writes a record whose fallback.reason is keyring-unavailable when an agentId is given', async () => {
    const credential = await resolveAcpProviderSupport('antigravity').resolveCredential!({ agentId: 'conv-1' });
    expect(credential).toBe(API_KEY_WITH_FALLBACK);
    const record = await readAntigravityLaunchCredential('conv-1');
    expect(record).toMatchObject({ method: 'gemini-api-key', fallback: { reason: 'keyring-unavailable' } });
  });

  it('writes no record without an agentId', async () => {
    const before = await readdir(join(overdeckHome, 'agents')).catch(() => []);
    const credential = await resolveAcpProviderSupport('antigravity').resolveCredential!({});
    expect(credential).toBe(API_KEY_WITH_FALLBACK);
    const after = await readdir(join(overdeckHome, 'agents')).catch(() => []);
    expect(after).toEqual(before);
  });
});
