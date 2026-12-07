/**
 * PAN-5496 W-2: ct-watch.json and readRelayCtAlert. Real files in a temporary directory.
 */
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CT_WATCH_FILE,
  readCtWatchState,
  readRelayCtAlert,
  writeCtWatchState,
  type CtUnknownCertificate,
  type CtWatchState,
} from '../../../../../src/lib/mcp/relay/ct-state.js';

const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const OTHER_HOST = 'bcdefghijkl2.mcp.overdeck.ai';
const NOW = Date.parse('2026-12-06T10:00:00.000Z');

function unknown(overrides: Partial<CtUnknownCertificate> = {}): CtUnknownCertificate {
  return {
    serial: '4a3f',
    issuer: "C=US, O=Let's Encrypt, CN=R11",
    names: [HOST],
    notBefore: '2026-12-01T00:00:00.000Z',
    notAfter: '2027-03-01T00:00:00.000Z',
    crtShId: 123456,
    firstSeenAt: '2026-12-06T09:00:00.000Z',
    reported: true,
    ...overrides,
  };
}

let root: string;
let dir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ct-state-'));
  dir = join(root, 'mcp-relay');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writeRaw(value: unknown): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, CT_WATCH_FILE), typeof value === 'string' ? value : JSON.stringify(value));
}

describe('ct-watch.json', () => {
  it('round-trips at mode 0600 in a 0700 directory', async () => {
    const state: CtWatchState = { hostname: HOST, checkedAt: '2026-12-06T09:30:00.000Z', unknown: [unknown()] };
    await writeCtWatchState(dir, state);
    expect(await readCtWatchState(dir, HOST)).toEqual(state);
    expect((await stat(join(dir, CT_WATCH_FILE))).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect(JSON.parse(await readFile(join(dir, CT_WATCH_FILE), 'utf8'))).toMatchObject({ v: 1, hostname: HOST });
  });

  it('reads a missing file as empty', async () => {
    expect(await readCtWatchState(dir, HOST)).toEqual({ hostname: HOST, checkedAt: null, unknown: [] });
  });

  it.each([
    ['invalid JSON', '{not json'],
    ['a non-object', '[1,2]'],
    ['v: 2', { v: 2, hostname: HOST, checkedAt: '2026-12-06T09:30:00.000Z', unknown: [unknown()] }],
    ['another hostname', { v: 1, hostname: OTHER_HOST, checkedAt: '2026-12-06T09:30:00.000Z', unknown: [unknown()] }],
  ])('reads %s as empty', async (_label, value) => {
    await writeRaw(value);
    expect(await readCtWatchState(dir, HOST)).toEqual({ hostname: HOST, checkedAt: null, unknown: [] });
  });

  it('drops a malformed unknown element and keeps its valid sibling', async () => {
    await writeRaw({
      v: 1,
      hostname: HOST,
      checkedAt: '2026-12-06T09:30:00.000Z',
      unknown: [{ ...unknown({ serial: 'bad' }), reported: 'yes' }, { ...unknown(), names: 'x' }, null, unknown({ serial: 'good' })],
    });
    const state = await readCtWatchState(dir, HOST);
    expect(state.unknown.map((entry) => entry.serial)).toEqual(['good']);
    expect(state.checkedAt).toBe('2026-12-06T09:30:00.000Z');
  });
});

describe('readRelayCtAlert', () => {
  it('is null with no file', async () => {
    expect(await readRelayCtAlert(dir, HOST, NOW)).toBeNull();
  });

  it('is false after a clean run', async () => {
    await writeCtWatchState(dir, { hostname: HOST, checkedAt: '2026-12-06T09:30:00.000Z', unknown: [] });
    expect(await readRelayCtAlert(dir, HOST, NOW)).toBe(false);
  });

  it('is false when every unknown certificate has expired', async () => {
    await writeCtWatchState(dir, {
      hostname: HOST,
      checkedAt: '2026-12-06T09:30:00.000Z',
      unknown: [unknown({ notAfter: '2026-12-01T00:00:00.000Z' })],
    });
    expect(await readRelayCtAlert(dir, HOST, NOW)).toBe(false);
  });

  it('is true while an unknown certificate is unexpired', async () => {
    await writeCtWatchState(dir, {
      hostname: HOST,
      checkedAt: '2026-12-06T09:30:00.000Z',
      unknown: [unknown({ serial: 'old', notAfter: '2026-12-01T00:00:00.000Z' }), unknown()],
    });
    expect(await readRelayCtAlert(dir, HOST, NOW)).toBe(true);
    expect(await readRelayCtAlert(dir, OTHER_HOST, NOW)).toBeNull();
  });
});
