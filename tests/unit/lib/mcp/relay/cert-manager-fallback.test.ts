/**
 * PAN-5495 W-6: the relay certificate manager's Google Trust Services fallback — when it
 * switches, the 60-second switch delay, keeping GTS certificates, and going back to the
 * primary. Fake timers and Date only; fs promises run on real I/O, so each wait for a
 * file write is a loop over real setImmediate turns, never a timer.
 */
import { X509Certificate } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTestCa, type TestCa } from '../../../../../services/mcp-relay/test-support/test-ca.ts';
import {
  CertificateAuthorityError,
  type CertificateAuthority,
  type CertificateAuthorityErrorCode,
  type ChallengeResponder,
  type IssuedPair,
} from '../../../../../src/lib/mcp/relay/acme.js';
import { getMcpRelayEab, type McpRelayEabResult } from '../../../../../src/lib/account/client.js';
import { _resetRelayCertificateOrdersForTests, backoffMs, eabFetcher, RelayCertificateManager } from '../../../../../src/lib/mcp/relay/cert-manager.js';
import {
  CERT_FILE,
  readAcmeState,
  readIssuedCertificates,
  recordIssuedCertificate,
  saveRelayCertificate,
  writeAcmeState,
} from '../../../../../src/lib/mcp/relay/cert-store.js';
import { createRelayCertificateSlot } from '../../../../../src/lib/mcp/relay/tls-ingress.js';

const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const PRIMARY_ID = 'acme-v02.api.letsencrypt.org';
const GTS_ID = 'dv.acme-v02.api.pki.goog';
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

let testCa: TestCa;
let root: string;
let dir: string;
let managers: RelayCertificateManager[];
let logs: string[];

beforeAll(async () => {
  testCa = await makeTestCa();
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'relay-cert-fallback-'));
  dir = join(root, 'mcp-relay');
  managers = [];
  logs = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(async () => {
  for (const manager of managers) manager.stop();
  vi.useRealTimers();
  _resetRelayCertificateOrdersForTests();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

type IssueFn = (hostname: string, challenges: ChallengeResponder) => Promise<IssuedPair>;

function authority(id: string, issue: IssueFn): CertificateAuthority & { calls: number } {
  const ca = {
    id,
    calls: 0,
    issue: (hostname: string, challenges: ChallengeResponder) => {
      ca.calls += 1;
      return issue(hostname, challenges);
    },
  };
  return ca;
}

const failingWith =
  (code: CertificateAuthorityErrorCode, message = 'refused'): IssueFn =>
  async () => {
    throw new CertificateAuthorityError(code, message);
  };

const succeeding: IssueFn = (hostname) => testCa.issueExpiring([hostname], new Date(Date.now() + 90 * DAY_MS));

function manager(primary: CertificateAuthority, fallback: CertificateAuthority | null) {
  const slot = createRelayCertificateSlot();
  const created = new RelayCertificateManager({
    hostname: HOST,
    dir,
    slot,
    authorityId: PRIMARY_ID,
    loadAuthority: async () => primary,
    ...(fallback === null ? {} : { fallback: { authorityId: GTS_ID, loadAuthority: async () => fallback } }),
    isTunnelOnline: () => true,
    log: (line) => logs.push(line),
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

/** A stored certificate with `daysLeft` remaining, recorded in issued.json as from `ca`. */
async function seed(ca: string, daysLeft: number): Promise<void> {
  const cert = await testCa.issueExpiring([HOST], new Date(Date.now() + daysLeft * DAY_MS));
  await saveRelayCertificate(dir, cert.keyPem, cert.certPem);
  const x509 = new X509Certificate(cert.certPem);
  await recordIssuedCertificate(dir, {
    hostname: HOST,
    serial: x509.serialNumber.toLowerCase(),
    notBefore: new Date(x509.validFrom).toISOString(),
    notAfter: new Date(x509.validTo).toISOString(),
    ca,
    obtainedAt: new Date().toISOString(),
  });
}

/** Persist a back-off that is already over, with the given CA counters. */
async function persistCounters(failures: number, primaryFailures: number, primaryRateLimited = false): Promise<void> {
  await writeAcmeState(dir, { hostname: HOST, failures, retryAt: Date.now() - 1, primaryFailures, primaryRateLimited });
}

describe('RelayCertificateManager fallback (PAN-5495 W-6)', () => {
  it('orders from the fallback 60 s after the primary answers rate_limited, and serves its certificate', async () => {
    const primary = authority(PRIMARY_ID, failingWith('rate_limited', 'too many certificates already issued'));
    const fallback = authority(GTS_ID, succeeding);
    const { manager: m, slot } = manager(primary, fallback);

    await m.start();
    expect(primary.calls).toBe(1);
    expect(m.status()).toMatchObject({
      state: 'waiting',
      nextAttemptAt: new Date(Date.now() + MINUTE_MS).toISOString(),
      error: { code: 'rate_limited' },
    });
    expect(await readAcmeState(dir)).toMatchObject({ failures: 1, primaryFailures: 1, primaryRateLimited: true });

    await vi.advanceTimersByTimeAsync(MINUTE_MS - 1);
    await settle();
    expect(fallback.calls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => fallback.calls === 1 && m.status().state === 'valid');

    expect(primary.calls).toBe(1);
    expect(slot.serving()).not.toBeNull();
    expect((await readIssuedCertificates(dir)).map((entry) => entry.ca)).toEqual([GTS_ID]);
    expect(logs).toContain('cert=ordering ca=fallback');
    expect(logs.some((line) => line.startsWith('cert=issued ') && line.endsWith(`ca=${GTS_ID}`))).toBe(true);
  });

  it('falls back 60 s after the third primary failure in a row', async () => {
    const primary = authority(PRIMARY_ID, failingWith('order_failed', 'dns'));
    const fallback = authority(GTS_ID, succeeding);
    const { manager: m } = manager(primary, fallback);

    await m.start();
    expect(m.status().nextAttemptAt).toBe(new Date(Date.now() + HOUR_MS).toISOString());
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    await until(() => primary.calls === 2 && m.status().state === 'waiting');
    expect(m.status().nextAttemptAt).toBe(new Date(Date.now() + 2 * HOUR_MS).toISOString());
    await vi.advanceTimersByTimeAsync(2 * HOUR_MS);
    await until(() => primary.calls === 3 && m.status().state === 'waiting');

    expect(m.status().nextAttemptAt).toBe(new Date(Date.now() + MINUTE_MS).toISOString());
    expect(fallback.calls).toBe(0);
    await vi.advanceTimersByTimeAsync(MINUTE_MS);
    await until(() => fallback.calls === 1 && m.status().state === 'valid');
    expect(primary.calls).toBe(3);
  });

  it('keeps a GTS certificate with 60 days left, and replaces it from the primary without the fallback dep', async () => {
    await seed(GTS_ID, 60);
    const primary = authority(PRIMARY_ID, succeeding);
    const fallback = authority(GTS_ID, succeeding);
    const withFallback = manager(primary, fallback);
    await withFallback.manager.start();
    await withFallback.manager.check();
    expect(primary.calls + fallback.calls).toBe(0);
    expect(withFallback.manager.status().state).toBe('valid');
    withFallback.manager.stop();

    const plain = authority(PRIMARY_ID, succeeding);
    const { manager: m } = manager(plain, null);
    await m.start();
    expect(plain.calls).toBe(1);
  });

  it('sends the next order to the primary after a fallback success', async () => {
    await persistCounters(3, 3);
    const primary = authority(PRIMARY_ID, succeeding);
    const fallback = authority(GTS_ID, succeeding);
    const { manager: m } = manager(primary, fallback);

    await m.start();
    expect(fallback.calls).toBe(1);
    expect(primary.calls).toBe(0);
    expect(await readAcmeState(dir)).toBeNull();

    await rm(join(dir, CERT_FILE));
    await m.check();
    expect(primary.calls).toBe(1);
    expect(fallback.calls).toBe(1);
  });

  it('goes back to the primary after backoffMs(failures) when the fallback is unavailable', async () => {
    await persistCounters(3, 3);
    const primary = authority(PRIMARY_ID, succeeding);
    const fallback = authority(GTS_ID, failingWith('fallback_unavailable', 'Google Trust Services is unavailable: gts_not_configured'));
    const { manager: m } = manager(primary, fallback);

    await m.start();
    expect(fallback.calls).toBe(1);
    expect(m.status()).toMatchObject({
      state: 'waiting',
      nextAttemptAt: new Date(Date.now() + backoffMs(4)).toISOString(),
      error: { code: 'fallback_unavailable' },
    });
    expect(await readAcmeState(dir)).toMatchObject({ failures: 4, primaryFailures: 0, primaryRateLimited: false });

    await vi.advanceTimersByTimeAsync(backoffMs(4));
    await until(() => primary.calls === 1 && m.status().state === 'valid');
    expect(fallback.calls).toBe(1);
  });

  it('tries the fallback again after a fallback order_failed', async () => {
    await persistCounters(3, 3);
    const primary = authority(PRIMARY_ID, succeeding);
    const fallback = authority(GTS_ID, failingWith('order_failed', 'tls-alpn-01 failed'));
    const { manager: m } = manager(primary, fallback);

    await m.start();
    expect(m.status().nextAttemptAt).toBe(new Date(Date.now() + backoffMs(4)).toISOString());
    await vi.advanceTimersByTimeAsync(backoffMs(4));
    await until(() => fallback.calls === 2 && m.status().state === 'waiting');
    expect(primary.calls).toBe(0);
  });

  it('a restarted manager with persisted primaryFailures 3 orders from the fallback', async () => {
    await persistCounters(3, 3);
    const primary = authority(PRIMARY_ID, succeeding);
    const fallback = authority(GTS_ID, succeeding);
    const { manager: m } = manager(primary, fallback);

    await m.start();
    expect(fallback.calls).toBe(1);
    expect(primary.calls).toBe(0);
    expect(m.status().state).toBe('valid');
  });

  it('without the fallback dep, keeps ordering from the primary with 1 h / 2 h / 4 h waits', async () => {
    const primary = authority(PRIMARY_ID, failingWith('rate_limited', 'too many'));
    const { manager: m } = manager(primary, null);

    await m.start();
    for (const [index, hours] of [1, 2, 4].entries()) {
      expect(m.status().nextAttemptAt).toBe(new Date(Date.now() + hours * HOUR_MS).toISOString());
      await vi.advanceTimersByTimeAsync(hours * HOUR_MS);
      await until(() => primary.calls === index + 2 && m.status().state === 'waiting');
    }
    expect(logs.every((line) => !line.includes('ca=fallback'))).toBe(true);
  });
});

describe('eabFetcher (PAN-5495 W-7, D-9)', () => {
  const TOKEN = `odd_${'b'.repeat(64)}`;

  async function failureOf(result: McpRelayEabResult): Promise<CertificateAuthorityError> {
    const error = await eabFetcher(async () => result)().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CertificateAuthorityError);
    return error as CertificateAuthorityError;
  }

  it('returns the key id and HMAC key on success', async () => {
    expect(await eabFetcher(async () => ({ ok: true, keyId: 'kid-1', hmacKey: 'mac-key' }))()).toEqual({ keyId: 'kid-1', hmacKey: 'mac-key' });
  });

  it('maps every failure kind to fallback_unavailable with a safe message', async () => {
    const addon = await failureOf({ ok: false, kind: 'relay_addon_required', message: 'The relay add-on is required.' });
    expect(addon).toMatchObject({ code: 'fallback_unavailable', message: 'The relay add-on is required.' });
    expect(await failureOf({ ok: false, kind: 'unauthorized', error: 'signed_out' })).toMatchObject({
      code: 'fallback_unavailable',
      message: 'Google Trust Services is unavailable: sign in to overdeck.ai (signed_out)',
    });
    expect(await failureOf({ ok: false, kind: 'refused', status: 503, error: 'gts_not_configured', message: null })).toMatchObject({
      code: 'fallback_unavailable',
      message: 'Google Trust Services is unavailable: gts_not_configured',
    });
    const unreachable = await failureOf({ ok: false, kind: 'unreachable', detail: 'x'.repeat(500) });
    expect(unreachable.code).toBe('fallback_unavailable');
    expect(unreachable.message).toHaveLength(200);
  });

  it('never puts the device token in a message', async () => {
    const fetchEab = () =>
      getMcpRelayEab('https://account.test', TOKEN, {
        fetch: async () => {
          throw new Error(`connect failed for Bearer ${TOKEN}`);
        },
      });
    const tokenFree = await eabFetcher(fetchEab)().catch((e: unknown) => e);
    expect(tokenFree).toMatchObject({ code: 'fallback_unavailable' });
    expect((tokenFree as Error).message).not.toContain(TOKEN);
  });
});
