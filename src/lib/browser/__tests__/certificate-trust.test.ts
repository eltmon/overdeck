import { X509Certificate } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import {
  CERTIFICATE_CANCEL_TTL_MS,
  CERTIFICATE_PROBE_CACHE_MAX,
  createCertificateProbe,
  describeCertificateFailure,
  INCOGNITO_TRUST_REASON,
  installCertificateHandler,
  PROBE_FAILED_REASON,
  readServerCertificate,
  spkiHash,
  spkiListArgs,
  takeCertificateCancel,
  UNTRUSTABLE_ERROR_REASON,
  type CertificateProbe,
} from '../certificate-trust.js';
import { createSqliteProfileStore } from '../profile-store.js';
import { BrowserCertificateNotFoundError, make } from '../profiles.js';
import { BrowserCertificateChangedError, BrowserCertificateNotTrustableError } from '../server-browser.js';
import { createSqliteSiteStore } from '../site-store.js';
import { hostHarness, memoryCertificates, settle, stopServerBrowser } from './browser-host-fakes.js';

// PAN-6044 WI-12: certificate trust per profile, bound to the leaf fingerprint (§5.10, D-8).

const FINGERPRINT = 'ab'.repeat(32);
const SPKI = 'A'.repeat(43) + '=';
/** A public test certificate (made with openssl for this test; its key was never kept). */
const TEST_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIDHzCCAgegAwIBAgIUSNaQnfLgXvLw6Zd0BzpAOBGWkkUwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIwNTE5MjU0NVoXDTI2MTIw
NjE5MjU0NVowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAljRAYIhDFA+1v9H/uhJZPZz/fNZciuHZ2q24kH+LUR6a
fEEpVZp3KZpSvW5V6cPKw5cOMte3ZTl+XYBtUev9KpsCbkSZOcdxnXRHbOgGccoU
EY/Oydh4a13pz43P4QR9JPy1kU7lA4gGZ980jC1mL6RGpa7econ8uZd2oMjmlHqt
W8UrVTM9QdX/2+hXCxyq4MpkZoZFSLyELj+8OQlbKZUPAY7s9pCrul6f9siN/im0
aEM0e706YT9uJ/CgY+l14Z6pFeD2wcA13e8/NtyvXfEaMFF4GvNC9Y8Lm86fxJSP
oZOjrmWZmaUF3l3Oml0EJsZFpD+9Fg1kflXbFgJajQIDAQABo2kwZzAdBgNVHQ4E
FgQUtGVaPw/Ig375TQfksjkVoQjICOAwHwYDVR0jBBgwFoAUtGVaPw/Ig375TQfk
sjkVoQjICOAwDwYDVR0TAQH/BAUwAwEB/zAUBgNVHREEDTALgglsb2NhbGhvc3Qw
DQYJKoZIhvcNAQELBQADggEBAEsX1wif4cQN5gO4mFn5QPjuwGVL45UT1qP8KGdm
r0Iy3NmHMbDzUtoiOX651s6eDni7HI6eFk6cbAAUT2C6W5ImSNEI488QAG63gbo0
gKKNTQKIssmnOCvSpURiWfdJZaz82BT5Bl+65pzBOG4mIhbgQ9qSjX6/KBlrtORn
wxbf/1kduVtOdA4CA3RxHAadZTrXPE51d2yL+WoeatZHl0wh9ZxUW3V9s6gigCsn
tQrFGVebcJBS7UYuK/ekH9kGLaQIVRDNoUOXfzBmP7xDAZTHTZYQFLfkVs3qO9j6
msSAwABSfUyMBVldfrBLsgFX6BVNBYD5NqLeBK8EFDzV1jc=
-----END CERTIFICATE-----`;
const TEST_SPKI = 'W/CH37+NvalM/KAu4S1fsYE7hcHBMEy4cgaHuIjYbP4=';
const probeResult: CertificateProbe = {
  issuer: 'Internal CA',
  subject: 'localhost',
  validFrom: '2026-01-01T00:00:00.000Z',
  validTo: '2027-01-01T00:00:00.000Z',
  fingerprint256: FINGERPRINT,
  spki256: SPKI,
};

class HandlerCdp extends EventEmitter {
  readonly sent: Array<{ method: string; params?: unknown }> = [];
  async send(method: string, params?: unknown) {
    this.sent.push({ method, params });
    return {};
  }
  answers() {
    return this.sent.filter((call) => call.method === 'Security.handleCertificateError').map((call) => call.params);
  }
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

afterEach(async () => {
  vi.useRealTimers();
  await stopServerBrowser();
});

describe('installCertificateHandler', () => {
  const setup = async () => {
    const cdp = new HandlerCdp();
    const tab = { cdp, certificateCancels: new Map() };
    await installCertificateHandler(tab as never, { now: () => 1_000, warn: () => undefined });
    const fire = async (requestURL: string, errorType = 'ERR_CERT_AUTHORITY_INVALID', eventId = 1) => {
      cdp.emit('Security.certificateError', { eventId, errorType, requestURL });
      await flush();
    };
    return { cdp, tab, fire };
  };

  it('enables the Security domain and overrides certificate errors', async () => {
    const { cdp } = await setup();
    expect(cdp.sent).toEqual([
      { method: 'Security.enable', params: undefined },
      { method: 'Security.setOverrideCertificateErrors', params: { override: true } },
    ]);
  });

  it('cancels every certificate error it sees and remembers each cancel (no probe decides)', async () => {
    const { cdp, tab, fire } = await setup();
    await fire('https://other.test/page#x', 'ERR_CERT_AUTHORITY_INVALID', 1);
    await fire('https://localhost:8443/', 'ERR_CERT_REVOKED', 2);
    expect(cdp.answers()).toEqual([
      { eventId: 1, action: 'cancel' },
      { eventId: 2, action: 'cancel' },
    ]);
    expect(takeCertificateCancel(tab as never, 'https://other.test/page', 1_000)).toBe('ERR_CERT_AUTHORITY_INVALID');
    expect(takeCertificateCancel(tab as never, 'https://other.test/page', 1_000)).toBeNull();
    expect(takeCertificateCancel(tab as never, 'https://localhost:8443/', 1_000 + CERTIFICATE_CANCEL_TTL_MS)).toBeNull();
  });
});

describe('the SPKI launch flag', () => {
  it("binds a partition to the profile's trusted keys", () => {
    expect(spkiListArgs([])).toEqual([]);
    expect(spkiListArgs(['a=', 'b=', 'a='])).toEqual(['--ignore-certificate-errors-spki-list=a=,b=']);
  });

  it('hashes the SubjectPublicKeyInfo the way Chromium does', () => {
    // Expected value from openssl: x509 -pubkey | pkey -pubin -outform der | dgst -sha256 -binary | base64.
    expect(spkiHash(new X509Certificate(TEST_CERTIFICATE).raw)).toBe(TEST_SPKI);
  });
});

describe('describeCertificateFailure', () => {
  it('is trustable for a supported error with a probe', async () => {
    expect(await describeCertificateFailure('https://localhost:8443/a', 'ERR_CERT_AUTHORITY_INVALID', async () => probeResult)).toEqual({
      url: 'https://localhost:8443/a',
      origin: 'https://localhost:8443',
      error: 'ERR_CERT_AUTHORITY_INVALID',
      code: -202,
      trustable: true,
      reason: null,
      issuer: 'Internal CA',
      subject: 'localhost',
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: '2027-01-01T00:00:00.000Z',
      fingerprint256: FINGERPRINT,
      spki256: SPKI,
    });
  });

  it('is never trustable in Incognito, with a reason', async () => {
    const failure = await describeCertificateFailure('https://localhost:8443/', 'ERR_CERT_AUTHORITY_INVALID', async () => probeResult, {
      incognito: true,
    });
    expect(failure).toMatchObject({ trustable: false, reason: INCOGNITO_TRUST_REASON, spki256: SPKI });
  });

  it('is not trustable for an unsupported error or a failed probe, with a reason', async () => {
    const revoked = await describeCertificateFailure('https://a.test/', 'ERR_CERT_REVOKED', async () => probeResult);
    expect(revoked).toMatchObject({ trustable: false, reason: UNTRUSTABLE_ERROR_REASON, code: -206, fingerprint256: null });
    const unreadable = await describeCertificateFailure('https://a.test/', 'ERR_CERT_DATE_INVALID', async () => null);
    expect(unreadable).toMatchObject({ trustable: false, reason: PROBE_FAILED_REASON, code: -201 });
  });
});

describe('the fingerprint probe', () => {
  const fakeConnect = (behaviour: 'ok' | 'error' | 'timeout') => {
    const calls: unknown[] = [];
    const connect = ((options: unknown) => {
      calls.push(options);
      const socket = Object.assign(new EventEmitter(), {
        destroy: vi.fn(),
        getPeerCertificate: () => ({
          issuer: { O: 'Internal CA', CN: 'Root' },
          subject: { CN: 'localhost' },
          valid_from: 'Jan  1 00:00:00 2026 GMT',
          valid_to: 'Jan  1 00:00:00 2027 GMT',
          fingerprint256: 'AB:CD:EF',
          raw: new X509Certificate(TEST_CERTIFICATE).raw,
        }),
      });
      setImmediate(() => socket.emit(behaviour === 'ok' ? 'secureConnect' : behaviour));
      return socket;
    }) as never;
    return { connect, calls };
  };

  it('reads the leaf certificate with verification off and normalizes the fingerprint', async () => {
    const { connect, calls } = fakeConnect('ok');
    expect(await readServerCertificate('https://staging.internal:8443', connect)).toEqual({
      issuer: 'Internal CA',
      subject: 'localhost',
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: '2027-01-01T00:00:00.000Z',
      fingerprint256: 'abcdef',
      spki256: TEST_SPKI,
    });
    expect(calls[0]).toMatchObject({ host: 'staging.internal', port: 8443, servername: 'staging.internal', rejectUnauthorized: false, timeout: 5_000 });
  });

  it('sends no servername to an IP address and uses port 443 by default', async () => {
    const { connect, calls } = fakeConnect('ok');
    await readServerCertificate('https://127.0.0.1', connect);
    expect(calls[0]).toMatchObject({ host: '127.0.0.1', port: 443 });
    expect(calls[0]).not.toHaveProperty('servername');
  });

  it('returns null on an error, a timeout or a non-https origin', async () => {
    expect(await readServerCertificate('https://a.test', fakeConnect('error').connect)).toBeNull();
    expect(await readServerCertificate('https://a.test', fakeConnect('timeout').connect)).toBeNull();
    expect(await readServerCertificate('http://a.test', fakeConnect('ok').connect)).toBeNull();
  });

  it('caches each origin for 60 s', async () => {
    let now = 0;
    const read = vi.fn(async () => probeResult);
    const probe = createCertificateProbe(read, () => now);
    await probe('https://a.test');
    now = 59_999;
    await probe('https://a.test');
    expect(read).toHaveBeenCalledTimes(1);
    now = 60_000;
    await probe('https://a.test');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('holds at most 64 origins and evicts the oldest first (security review)', async () => {
    const read = vi.fn(async () => probeResult);
    const probe = createCertificateProbe(read, () => 0);
    for (let index = 0; index <= CERTIFICATE_PROBE_CACHE_MAX; index += 1) await probe(`https://host-${index}.test`);
    expect(read).toHaveBeenCalledTimes(CERTIFICATE_PROBE_CACHE_MAX + 1);
    await probe(`https://host-${CERTIFICATE_PROBE_CACHE_MAX}.test`);
    expect(read).toHaveBeenCalledTimes(CERTIFICATE_PROBE_CACHE_MAX + 1);
    await probe('https://host-0.test');
    expect(read).toHaveBeenCalledTimes(CERTIFICATE_PROBE_CACHE_MAX + 2);
  });
});

describe('certificate failures in the host (PAN-6044)', () => {
  const failOnCertificate = async (probe: CertificateProbe | null, profileId = 'p-1') => {
    const certificates = memoryCertificates(async () => probe);
    const harness = hostHarness({ deps: { certificates } });
    const host = await harness.host();
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'floating' }, profileId }));
    const page = harness.contexts.get(profileId)!.pagesOpened[0]!;
    const cdp = harness.contexts.get(profileId)!.cdps.get(page)!;
    cdp.emit('Security.certificateError', { eventId: 7, errorType: 'ERR_CERT_AUTHORITY_INVALID', requestURL: 'https://localhost:8443/' });
    await settle();
    page.fail('https://localhost:8443/', 'net::ERR_ABORTED');
    await settle();
    return { harness, host, tab, page, certificates };
  };

  it('turns a main-frame ERR_ABORTED that matches a certificate cancel into LoadFailed and certificateError', async () => {
    const { host, tab } = await failOnCertificate(probeResult);
    const snapshot = await Effect.runPromise(host.getTab(tab.tabId));
    expect(snapshot.navStatus).toEqual({
      _tag: 'LoadFailed',
      url: 'https://localhost:8443/',
      title: '',
      code: -202,
      description: 'net::ERR_CERT_AUTHORITY_INVALID',
    });
    expect(snapshot.certificateError).toMatchObject({ trustable: true, fingerprint256: FINGERPRINT, origin: 'https://localhost:8443' });
  });

  it('reports nothing for an ordinary ERR_ABORTED', async () => {
    const harness = hostHarness();
    const host = await harness.host();
    const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'floating' }, url: 'https://a.test' }));
    harness.context.pagesOpened[0]!.fail('https://b.test/', 'net::ERR_ABORTED');
    await settle();
    const snapshot = await Effect.runPromise(host.getTab(tab.tabId));
    expect(snapshot.navStatus._tag).toBe('Loading');
    expect(snapshot.certificateError).toBeUndefined();
  });

  const seen = { origin: 'https://localhost:8443', fingerprint256: FINGERPRINT };

  it('trustCertificate stores the key, restarts the partition so Chromium launches with it, and loads the URL again', async () => {
    const { harness, host, tab, page, certificates } = await failOnCertificate(probeResult);
    const trusted = await Effect.runPromise(host.trustCertificate(tab.tabId, seen));
    expect(trusted.certificateError).toBeUndefined();
    expect(certificates.records).toEqual([expect.objectContaining({ origin: 'https://localhost:8443', fingerprint256: FINGERPRINT, spki256: SPKI })]);
    expect(await certificates.trustedSpkis('p-1')).toEqual([SPKI]);
    // The old Chromium is gone; a new partition loads the page.
    expect(page.closed).toBe(true);
    expect(harness.contextOpens.get('p-1')).toBe(2);
    expect(harness.contexts.get('p-1')!.pagesOpened.at(-1)!.gotos).toEqual(['https://localhost:8443/']);
  });

  it('trustCertificate refuses when the current failure is not the one the operator saw (security review)', async () => {
    const { host, tab, certificates } = await failOnCertificate(probeResult);
    for (const other of [{ ...seen, fingerprint256: 'cd'.repeat(32) }, { ...seen, origin: 'https://evil.test' }]) {
      expect(await Effect.runPromise(Effect.flip(host.trustCertificate(tab.tabId, other)))).toBeInstanceOf(BrowserCertificateChangedError);
    }
    expect(certificates.records).toEqual([]);
  });

  it('trustCertificate fails when the failure cannot be trusted, and in Incognito', async () => {
    const { host, tab } = await failOnCertificate(null);
    expect((await Effect.runPromise(host.getTab(tab.tabId))).certificateError).toMatchObject({
      trustable: false,
      reason: PROBE_FAILED_REASON,
    });
    expect(await Effect.runPromise(Effect.flip(host.trustCertificate(tab.tabId, seen)))).toBeInstanceOf(BrowserCertificateNotTrustableError);

    const incognito = await failOnCertificate(probeResult, 'incognito');
    expect((await Effect.runPromise(incognito.host.getTab(incognito.tab.tabId))).certificateError).toMatchObject({
      trustable: false,
      reason: INCOGNITO_TRUST_REASON,
    });
  });

  it('a new main-frame navigation clears the certificate failure', async () => {
    const { host, tab, page } = await failOnCertificate(probeResult);
    page.load('https://a.test/', 'A');
    await settle();
    expect((await Effect.runPromise(host.getTab(tab.tabId))).certificateError).toBeUndefined();
  });
});

describe('BrowserProfiles.forgetCertificate (PAN-6044)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6044-forget-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
  });

  afterEach(() => {
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('deletes the record and restarts its partition', async () => {
    const harness = hostHarness();
    const host = await harness.host();
    await Effect.runPromise(host.openTab({ owner: { kind: 'floating' }, profileId: 'p-1' }));
    const restartPartition = vi.spyOn(host, 'restartPartition');
    const sites = createSqliteSiteStore();
    const profiles = createSqliteProfileStore({ sites });
    const record = await sites.insertTrust({
      profileId: 'p-1', origin: 'https://localhost:8443', error: 'ERR_CERT_AUTHORITY_INVALID',
      fingerprint256: FINGERPRINT, spki256: SPKI, issuer: 'CA', subject: 'localhost', validTo: null,
    });
    const service = make(host, {
      profiles, sites,
      resolution: { profiles, readConfig: () => DEFAULT_NORMALIZED_BROWSER, projectForIssue: async () => null, projectForConversation: async () => null, now: Date.now },
      readConfig: () => DEFAULT_NORMALIZED_BROWSER,
      readSettings: async () => ({ defaultProfile: 'default', profileScope: 'shared', identity: 'standard' }),
      saveSettings: async () => ({ defaultProfile: 'default', profileScope: 'shared', identity: 'standard' }),
      profilesDir: () => '/test', linkedEnvironmentIds: async () => [], readdir: async () => [], rm: async () => undefined,
      workspaceState: async () => 'present' as const, projectState: async () => 'present' as const, newProfileId: () => 'p-x', now: Date.now, warn: () => undefined,
    });

    expect(await Effect.runPromise(service.forgetCertificate(record.id))).toEqual({ reloadedTabs: 1 });
    expect(restartPartition).toHaveBeenCalledExactlyOnceWith('p-1');
    expect(await sites.listTrust('p-1')).toEqual([]);
    expect(await Effect.runPromise(Effect.flip(service.forgetCertificate(record.id)))).toBeInstanceOf(BrowserCertificateNotFoundError);
  });
});
