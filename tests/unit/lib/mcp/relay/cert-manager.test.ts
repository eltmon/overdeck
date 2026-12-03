/**
 * PAN-5493 W-4: when the relay certificate manager orders, the single-flight order, the
 * challenge and serving contexts, and the issued.json record. A fake CertificateAuthority
 * signs with a runtime test CA; files live in a temporary directory; timers and Date are
 * faked (setImmediate stays real so fs promises and TLS keep working).
 */
import { X509Certificate } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTestCa, type IssuedCert, type TestCa } from '../../../../../services/mcp-relay/test-support/test-ca.ts';
import type { CertificateAuthority, ChallengeResponder, IssuedPair } from '../../../../../src/lib/mcp/relay/acme.js';
import {
  _resetRelayCertificateOrdersForTests,
  RelayCertificateManager,
  renewalDue,
} from '../../../../../src/lib/mcp/relay/cert-manager.js';
import {
  CERT_FILE,
  CERT_KEY_FILE,
  readIssuedCertificates,
  recordIssuedCertificate,
  saveRelayCertificate,
} from '../../../../../src/lib/mcp/relay/cert-store.js';
import { createRelayCertificateSlot, type RelayCertificateSlot } from '../../../../../src/lib/mcp/relay/tls-ingress.js';

const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const DAY_MS = 24 * 60 * 60 * 1000;
const STAGING = 'acme-staging-v02.api.letsencrypt.org';

let testCa: TestCa;
let ninetyDay: IssuedCert;
let challengeCert: IssuedCert;
let dir: string;
let root: string;
let logs: string[];
let managers: RelayCertificateManager[];

beforeAll(async () => {
  testCa = await makeTestCa();
  ninetyDay = await testCa.issueExpiring([HOST], new Date(Date.now() + 90 * DAY_MS));
  challengeCert = await testCa.issue([HOST]);
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'relay-cert-manager-'));
  dir = join(root, 'mcp-relay');
  logs = [];
  managers = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(async () => {
  for (const manager of managers) manager.stop();
  vi.useRealTimers();
  _resetRelayCertificateOrdersForTests();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

interface FakeAuthority extends CertificateAuthority {
  calls: string[];
}

/** A fake CA; `onIssue` may set challenges or wait before the pair is returned. */
function fakeAuthority(onIssue?: (challenges: ChallengeResponder) => Promise<void>): FakeAuthority {
  const authority: FakeAuthority = {
    id: 'test-ca',
    calls: [],
    async issue(hostname: string, challenges: ChallengeResponder): Promise<IssuedPair> {
      authority.calls.push(hostname);
      await onIssue?.(challenges);
      return testCa.issueExpiring([hostname], new Date(Date.now() + 90 * DAY_MS));
    },
  };
  return authority;
}

function manager(
  authority: CertificateAuthority,
  opts: { slot?: RelayCertificateSlot; online?: () => boolean } = {},
): { manager: RelayCertificateManager; slot: RelayCertificateSlot } {
  const slot = opts.slot ?? createRelayCertificateSlot();
  const created = new RelayCertificateManager({
    hostname: HOST,
    dir,
    slot,
    authorityId: 'test-ca',
    loadAuthority: async () => authority,
    isTunnelOnline: opts.online ?? (() => true),
    log: (line) => logs.push(line),
  });
  managers.push(created);
  return { manager: created, slot };
}

async function seed(cert: IssuedCert, ca: string): Promise<string> {
  await saveRelayCertificate(dir, cert.keyPem, cert.certPem);
  const x509 = new X509Certificate(cert.certPem);
  const serial = x509.serialNumber.toLowerCase();
  await recordIssuedCertificate(dir, {
    hostname: HOST,
    serial,
    notBefore: new Date(x509.validFrom).toISOString(),
    notAfter: new Date(x509.validTo).toISOString(),
    ca,
    obtainedAt: new Date().toISOString(),
  });
  return serial;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Let real I/O callbacks run until `cond` holds (no timers involved). */
async function until(cond: () => boolean): Promise<void> {
  // performance.now() is not faked, so this bounds the wait in real time.
  const deadline = performance.now() + 10_000;
  while (!cond() && performance.now() < deadline) await new Promise((r) => setImmediate(r));
  expect(cond()).toBe(true);
}

describe('renewalDue', () => {
  it('uses min(30 days, lifetime / 3)', () => {
    const ninety = { notBefore: 0, notAfter: 90 * DAY_MS };
    expect(renewalDue(ninety, 90 * DAY_MS - 31 * DAY_MS)).toBe(false);
    expect(renewalDue(ninety, 90 * DAY_MS - 29 * DAY_MS)).toBe(true);
    const six = { notBefore: 0, notAfter: 6 * DAY_MS };
    expect(renewalDue(six, 3 * DAY_MS)).toBe(false);
    expect(renewalDue(six, 5 * DAY_MS)).toBe(true);
  });
});

describe('RelayCertificateManager', () => {
  it('orders a certificate for an empty dir with the tunnel online and serves it', async () => {
    const authority = fakeAuthority();
    const { manager: m, slot } = manager(authority);

    await m.start();

    expect(authority.calls).toEqual([HOST]);
    expect(slot.serving()).not.toBeNull();
    await expect(stat(join(dir, CERT_FILE))).resolves.toBeDefined();
    await expect(stat(join(dir, CERT_KEY_FILE))).resolves.toBeDefined();
    const issued = await readIssuedCertificates(dir);
    expect(issued).toHaveLength(1);
    expect(issued[0]).toMatchObject({ hostname: HOST, ca: 'test-ca' });
    expect(issued[0]!.serial).toMatch(/^[0-9a-f]+$/);
    expect(m.status()).toEqual({ state: 'valid', expiresAt: issued[0]!.notAfter, nextAttemptAt: null, error: null });
    expect(logs.some((line) => line.startsWith('cert=issued expiresAt='))).toBe(true);
  });

  it('does not order while the tunnel is offline, and orders once it is online', async () => {
    let online = false;
    const authority = fakeAuthority();
    const { manager: m, slot } = manager(authority, { online: () => online });

    await m.start();
    expect(authority.calls).toEqual([]);
    expect(slot.serving()).toBeNull();
    expect(m.status().state).toBe('none');

    online = true;
    await m.check();
    expect(authority.calls).toEqual([HOST]);
    await m.check();
    expect(authority.calls).toEqual([HOST]);
  });

  it('keeps a recorded certificate with 31 days left and renews it with 29 days left', async () => {
    const serial = await seed(ninetyDay, 'test-ca');
    const notAfter = Date.parse(new X509Certificate(ninetyDay.certPem).validTo);
    const authority = fakeAuthority();
    const { manager: m, slot } = manager(authority);

    vi.setSystemTime(notAfter - 31 * DAY_MS);
    await m.start();
    expect(authority.calls).toEqual([]);
    expect(slot.serving()).not.toBeNull();
    expect(m.status()).toMatchObject({ state: 'valid', expiresAt: new Date(notAfter).toISOString() });
    expect(logs).toContain(`cert=loaded expiresAt=${new Date(notAfter).toISOString()}`);

    vi.setSystemTime(notAfter - 29 * DAY_MS);
    await m.check();
    expect(authority.calls).toEqual([HOST]);
    const issued = await readIssuedCertificates(dir);
    expect(issued.map((e) => e.serial)).toContain(serial);
    expect(issued).toHaveLength(2);
  });

  it('serves a certificate recorded only for the staging CA and replaces it', async () => {
    const stagingSerial = await seed(ninetyDay, STAGING);
    let servedDuringOrder: unknown = null;
    const { manager: m, slot } = manager(
      fakeAuthority(async () => {
        servedDuringOrder = slot.serving();
      }),
    );

    await m.start();

    expect(servedDuringOrder).not.toBeNull();
    const issued = await readIssuedCertificates(dir);
    expect(issued.map((e) => e.ca)).toEqual([STAGING, 'test-ca']);
    expect(issued[1]!.serial).not.toBe(stagingSerial);
    expect(slot.serving()).not.toBe(servedDuringOrder);
  });

  it('runs one order for two managers sharing a dir', async () => {
    const gate = deferred();
    const authority = fakeAuthority(() => gate.promise);
    const first = manager(authority);
    const second = manager(authority);

    const firstStart = first.manager.start();
    await until(() => authority.calls.length === 1);
    await second.manager.start();
    expect(second.slot.serving()).toBeNull();

    gate.resolve();
    await firstStart;
    await until(() => second.slot.serving() !== null);
    expect(authority.calls).toEqual([HOST]);
    expect(first.slot.serving()).not.toBeNull();
    await second.manager.check();
    expect(authority.calls).toEqual([HOST]);
  });

  it('holds the challenge context only while the order runs', async () => {
    let challengeDuringOrder: unknown = null;
    const { manager: m, slot } = manager(
      fakeAuthority(async (challenges) => {
        challenges.set(challengeCert.keyPem, challengeCert.certPem);
        challengeDuringOrder = slot.challenge();
        expect(m.status().state).toBe('ordering');
      }),
    );

    await m.start();

    expect(challengeDuringOrder).not.toBeNull();
    expect(slot.challenge()).toBeNull();
  });

  it('clears the challenge on stop, and a late order writes its files but never the slot', async () => {
    const gate = deferred();
    let challengeSet = false;
    const authority = fakeAuthority(async (challenges) => {
      challenges.set(challengeCert.keyPem, challengeCert.certPem);
      challengeSet = true;
      await gate.promise;
    });
    const { manager: m, slot } = manager(authority);

    const started = m.start();
    await until(() => challengeSet);
    expect(slot.challenge()).not.toBeNull();

    m.stop();
    expect(slot.challenge()).toBeNull();
    slot.setServing(null);

    gate.resolve();
    await started;
    expect(slot.serving()).toBeNull();
    expect(slot.challenge()).toBeNull();
    expect(await readIssuedCertificates(dir)).toHaveLength(1);
    await expect(stat(join(dir, CERT_FILE))).resolves.toBeDefined();
  });

  it('never logs PEM text', async () => {
    const { manager: m } = manager(
      fakeAuthority(async (challenges) => {
        challenges.set(challengeCert.keyPem, challengeCert.certPem);
      }),
    );
    await m.start();
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.some((line) => line.includes('BEGIN'))).toBe(false);
  });
});
