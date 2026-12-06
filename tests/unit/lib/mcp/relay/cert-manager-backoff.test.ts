/**
 * PAN-5493 W-5: the relay certificate manager's back-off (1 h doubling to 24 h), its
 * persistence across a restart in acme-state.json, and the 15-minute order watchdog.
 * Fake timers and Date only; fs promises run on real I/O, so each wait for a file
 * write is a loop over real setImmediate turns, never a timer.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTestCa, type TestCa } from '../../../../../services/mcp-relay/test-support/test-ca.ts';
import {
  CertificateAuthorityError,
  type CertificateAuthority,
  type ChallengeResponder,
  type IssuedPair,
} from '../../../../../src/lib/mcp/relay/acme.js';
import {
  _resetRelayCertificateOrdersForTests,
  backoffMs,
  ORDER_TIMEOUT_MS,
  RelayCertificateManager,
} from '../../../../../src/lib/mcp/relay/cert-manager.js';
import {
  ACME_STATE_FILE,
  readAcmeState,
  readIssuedCertificates,
  writeAcmeState,
} from '../../../../../src/lib/mcp/relay/cert-store.js';
import { createRelayCertificateSlot, type RelayCertificateSlot } from '../../../../../src/lib/mcp/relay/tls-ingress.js';

const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const HOST_B = 'bcdefghijkl2.mcp.overdeck.ai';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

let testCa: TestCa;
let root: string;
let dir: string;
let managers: RelayCertificateManager[];

beforeAll(async () => {
  testCa = await makeTestCa();
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'relay-cert-backoff-'));
  dir = join(root, 'mcp-relay');
  managers = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(async () => {
  for (const manager of managers) manager.stop();
  vi.useRealTimers();
  _resetRelayCertificateOrdersForTests();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

type IssueFn = (hostname: string, challenges: ChallengeResponder) => Promise<IssuedPair>;

function authority(issue: IssueFn): CertificateAuthority & { calls: number } {
  const ca = {
    id: 'test-ca',
    calls: 0,
    issue: (hostname: string, challenges: ChallengeResponder) => {
      ca.calls += 1;
      return issue(hostname, challenges);
    },
  };
  return ca;
}

const failing: IssueFn = async () => {
  throw new CertificateAuthorityError('order_failed', 'dns');
};

const succeeding: IssueFn = (hostname) => testCa.issueExpiring([hostname], new Date(Date.now() + 90 * DAY_MS));

function manager(ca: CertificateAuthority, hostname = HOST): { manager: RelayCertificateManager; slot: RelayCertificateSlot } {
  const slot = createRelayCertificateSlot();
  const created = new RelayCertificateManager({
    hostname,
    dir,
    slot,
    authorityId: 'test-ca',
    loadAuthority: async () => ca,
    isTunnelOnline: () => true,
    log: () => {},
  });
  managers.push(created);
  return { manager: created, slot };
}

/** Let real I/O callbacks run until `cond` holds. */
async function until(cond: () => boolean): Promise<void> {
  // performance.now() is not faked, so this bounds the wait in real time.
  const deadline = performance.now() + 10_000;
  while (!cond() && performance.now() < deadline) await new Promise((r) => setImmediate(r));
  expect(cond()).toBe(true);
}

/** Let real I/O callbacks run for a while (to show nothing more happens). */
async function settle(): Promise<void> {
  const end = performance.now() + 100;
  while (performance.now() < end) await new Promise((r) => setImmediate(r));
}

describe('backoffMs', () => {
  it('doubles from 1 h to a 24 h ceiling', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map((n) => backoffMs(n) / HOUR_MS)).toEqual([1, 2, 4, 8, 16, 24, 24, 24]);
  });
});

describe('RelayCertificateManager back-off', () => {
  it('waits 1, 2, 4, 8, 16, 24 and 24 hours between failed attempts', async () => {
    const ca = authority(failing);
    const { manager: m } = manager(ca);

    await m.start();
    expect(ca.calls).toBe(1);

    for (const [index, hours] of [1, 2, 4, 8, 16, 24, 24].entries()) {
      await vi.advanceTimersByTimeAsync(hours * HOUR_MS - 1);
      await settle();
      expect(ca.calls).toBe(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      await until(() => ca.calls === index + 2 && m.status().state === 'waiting');
    }
  });

  it('reports waiting with the next attempt, and persists the wait', async () => {
    const ca = authority(failing);
    const { manager: m } = manager(ca);

    await m.start();

    const retryAt = Date.now() + HOUR_MS;
    expect(m.status()).toEqual({
      state: 'waiting',
      expiresAt: null,
      nextAttemptAt: new Date(retryAt).toISOString(),
      error: { code: 'order_failed', message: 'dns' },
    });
    const raw = JSON.parse(await readFile(join(dir, ACME_STATE_FILE), 'utf8')) as unknown;
    expect(raw).toEqual({ v: 1, hostname: HOST, failures: 1, retryAt, primaryFailures: 0, primaryRateLimited: false });
  });

  it('keeps a restarted manager waiting until retryAt, then continues the doubling', async () => {
    const first = manager(authority(failing));
    await first.manager.start();
    first.manager.stop();
    const retryAt = (await readAcmeState(dir))!.retryAt;

    const ca = authority(failing);
    const { manager: m } = manager(ca);
    await m.start();
    expect(ca.calls).toBe(0);
    expect(m.status().state).toBe('waiting');

    await vi.advanceTimersByTimeAsync(retryAt - Date.now() - 1);
    await settle();
    expect(ca.calls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => ca.calls === 1 && m.status().state === 'waiting');

    expect(await readAcmeState(dir)).toEqual({ hostname: HOST, failures: 2, retryAt: Date.now() + 2 * HOUR_MS, primaryFailures: 0, primaryRateLimited: false });
  });

  it('orders nothing from a check that runs before start has restored the back-off', async () => {
    await writeAcmeState(dir, { hostname: HOST, failures: 2, retryAt: Date.now() + 2 * HOUR_MS });
    const ca = authority(succeeding);
    const { manager: m } = manager(ca);

    // The tunnel can report online before start() has read acme-state.json.
    await m.check();
    expect(ca.calls).toBe(0);
    await m.start();

    expect(ca.calls).toBe(0);
    expect(m.status().state).toBe('waiting');
  });

  it('ignores a back-off state written for another hostname', async () => {
    await writeAcmeState(dir, { hostname: HOST_B, failures: 3, retryAt: Date.now() + 4 * HOUR_MS });
    const ca = authority(succeeding);
    const { manager: m } = manager(ca);

    await m.start();

    expect(ca.calls).toBe(1);
    expect(m.status().state).toBe('valid');
  });

  it('clears the error and deletes acme-state.json after a success', async () => {
    let fail = true;
    const ca = authority((hostname, challenges) => (fail ? failing(hostname, challenges) : succeeding(hostname, challenges)));
    const { manager: m } = manager(ca);

    await m.start();
    expect(await readAcmeState(dir)).not.toBeNull();

    fail = false;
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    await until(() => m.status().state === 'valid');

    expect(m.status().error).toBeNull();
    expect(m.status().nextAttemptAt).toBeNull();
    expect(await readAcmeState(dir)).toBeNull();
    await expect(readFile(join(dir, ACME_STATE_FILE), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('RelayCertificateManager order watchdog', () => {
  it('times out a hung order, backs off, and discards its late result', async () => {
    const challengeCert = await testCa.issue([HOST]);
    let releaseStale!: (pair: IssuedPair) => void;
    const ca = authority((hostname, challenges) => {
      if (ca.calls === 1) {
        challenges.set(challengeCert.keyPem, challengeCert.certPem);
        return new Promise<IssuedPair>((resolve) => {
          releaseStale = resolve;
        });
      }
      return new Promise<IssuedPair>(() => {}); // the retry hangs too
    });
    const { manager: m, slot } = manager(ca);

    void m.start();
    await until(() => ca.calls === 1);
    expect(slot.challenge()).not.toBeNull();
    expect(m.status().state).toBe('ordering');

    await vi.advanceTimersByTimeAsync(ORDER_TIMEOUT_MS);
    await until(() => m.status().state === 'waiting');
    expect(m.status().error?.code).toBe('order_timeout');
    expect(slot.challenge()).toBeNull();

    await vi.advanceTimersByTimeAsync(HOUR_MS);
    await until(() => ca.calls === 2);

    releaseStale(await succeeding(HOST, { set: () => {}, clear: () => {} }));
    await settle();
    expect(await readIssuedCertificates(dir)).toEqual([]);
    expect(slot.serving()).toBeNull();
  });
});
