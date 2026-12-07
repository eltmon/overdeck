import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ChallengeStore,
  type ControlCertIssuer,
  ControlTls,
  prefixedDuplex,
  writeSecretFile,
} from '../../../../services/mcp-relay/src/control-tls.ts';
import type { LogEvent, LogFields } from '../../../../services/mcp-relay/src/log.ts';
import { systemScheduler } from '../../../../services/mcp-relay/src/tunnels.ts';
import { makeTestCa, type TestCa } from '../../../../services/mcp-relay/test-support/test-ca.ts';

const CONTROL_HOST = 'mcp-relay.overdeck.ai';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let dir: string;
let ca: TestCa;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mcp-relay-control-tls-'));
  ca = await makeTestCa();
  vi.useFakeTimers();
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

/** A log that lets a test await the next line with a given event. */
function waitableLog() {
  const lines: Array<{ event: LogEvent; fields?: LogFields }> = [];
  const waiters: Array<{ event: LogEvent; resolve: () => void }> = [];
  const log = (event: LogEvent, fields?: LogFields) => {
    lines.push({ event, fields });
    for (const waiter of waiters.splice(0)) {
      if (waiter.event === event) waiter.resolve();
      else waiters.push(waiter);
    }
  };
  const next = (event: LogEvent) => new Promise<void>((resolve) => waiters.push({ event, resolve }));
  return { lines, log, next };
}

function countingIssuer(impl: (store: ChallengeStore) => Promise<{ keyPem: string; certPem: string }>) {
  const issuer = { calls: 0, issue: (_hostname: string, store: ChallengeStore) => { issuer.calls += 1; return impl(store); } };
  return issuer satisfies ControlCertIssuer;
}

describe('ControlTls (PAN-5491 W-7)', () => {
  it('orders a certificate for an empty data dir and stores it 0600 in a 0700 dir', async () => {
    const { log, next } = waitableLog();
    const issuer = countingIssuer(() => ca.issue([CONTROL_HOST]));
    const control = new ControlTls({ dataDir: dir, hostname: CONTROL_HOST, issuer, scheduler: systemScheduler, log });
    const issued = next('cert_issued');
    await control.start();
    await issued;
    expect(issuer.calls).toBe(1);
    expect(control.serving()).not.toBeNull();
    expect((await stat(join(dir, 'control'))).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, 'control', 'key.pem'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'control', 'cert.pem'))).mode & 0o777).toBe(0o600);
    control.stop();
  });

  it('stores a gateway-host certificate in its own subdirectory (PAN-6243 WI-3)', async () => {
    const { log, next } = waitableLog();
    const issuer = countingIssuer(() => ca.issue(['mcp.overdeck.ai']));
    const gateway = new ControlTls({ dataDir: dir, hostname: 'mcp.overdeck.ai', subdir: 'gateway-host', issuer, scheduler: systemScheduler, log });
    const issued = next('cert_issued');
    await gateway.start();
    await issued;
    expect(gateway.serving()).not.toBeNull();
    expect((await stat(join(dir, 'gateway-host', 'key.pem'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'gateway-host', 'cert.pem'))).mode & 0o777).toBe(0o600);
    await expect(stat(join(dir, 'control'))).rejects.toMatchObject({ code: 'ENOENT' });
    gateway.stop();
  });

  it('keeps a stored certificate with 31 days left and renews one with 29 days left', async () => {
    const fresh = await ca.issueExpiring([CONTROL_HOST], new Date(Date.now() + 31 * DAY));
    await writeSecretFile(join(dir, 'control', 'key.pem'), fresh.keyPem);
    await writeSecretFile(join(dir, 'control', 'cert.pem'), fresh.certPem);
    const first = waitableLog();
    const keepIssuer = countingIssuer(() => ca.issue([CONTROL_HOST]));
    const keep = new ControlTls({ dataDir: dir, hostname: CONTROL_HOST, issuer: keepIssuer, scheduler: systemScheduler, log: first.log });
    await keep.start();
    expect(keepIssuer.calls).toBe(0);
    expect(keep.serving()).not.toBeNull();
    expect(first.lines.map((l) => l.event)).toEqual(['cert_loaded']);
    keep.stop();

    const old = await ca.issueExpiring([CONTROL_HOST], new Date(Date.now() + 29 * DAY));
    await writeSecretFile(join(dir, 'control', 'key.pem'), old.keyPem);
    await writeSecretFile(join(dir, 'control', 'cert.pem'), old.certPem);
    const second = waitableLog();
    const renewIssuer = countingIssuer(() => ca.issue([CONTROL_HOST]));
    const renew = new ControlTls({ dataDir: dir, hostname: CONTROL_HOST, issuer: renewIssuer, scheduler: systemScheduler, log: second.log });
    const issued = second.next('cert_issued');
    await renew.start();
    await issued;
    expect(renewIssuer.calls).toBe(1);
    renew.stop();
  });

  it('treats a stored certificate for another hostname as missing', async () => {
    const other = await ca.issue(['example.com']);
    await writeSecretFile(join(dir, 'control', 'key.pem'), other.keyPem);
    await writeSecretFile(join(dir, 'control', 'cert.pem'), other.certPem);
    const { log, next } = waitableLog();
    const issuer = countingIssuer(() => ca.issue([CONTROL_HOST]));
    const control = new ControlTls({ dataDir: dir, hostname: CONTROL_HOST, issuer, scheduler: systemScheduler, log });
    const issued = next('cert_issued');
    await control.start();
    await issued;
    expect(issuer.calls).toBe(1);
    control.stop();
  });

  it('retries a failing issuer after 1 h, then 2 h, then 4 h', async () => {
    const { log, next, lines } = waitableLog();
    const issuer = countingIssuer(() => Promise.reject(new Error('acme down')));
    const control = new ControlTls({ dataDir: dir, hostname: CONTROL_HOST, issuer, scheduler: systemScheduler, log });
    let failed = next('cert_failed');
    await control.start();
    await failed;
    expect(issuer.calls).toBe(1);
    expect(lines.at(-1)).toEqual({ event: 'cert_failed', fields: { hostname: CONTROL_HOST, outcome: 'acme down' } });
    for (const [n, wait] of [[2, 1 * HOUR], [3, 2 * HOUR], [4, 4 * HOUR]] as const) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(issuer.calls).toBe(n - 1);
      failed = next('cert_failed');
      await vi.advanceTimersByTimeAsync(1);
      expect(issuer.calls).toBe(n);
      await failed;
    }
    expect(control.serving()).toBeNull();
    control.stop();
  });

  it('runs one order at a time and exposes the challenge only while the issuer holds it', async () => {
    const { log, next } = waitableLog();
    const alpn = await ca.issue([CONTROL_HOST]);
    const final = await ca.issue([CONTROL_HOST]);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const issuer = countingIssuer(async (store) => {
      store.set(alpn.keyPem, alpn.certPem);
      await held;
      store.clear();
      return final;
    });
    const control = new ControlTls({ dataDir: dir, hostname: CONTROL_HOST, issuer, scheduler: systemScheduler, log });
    expect(control.challenge()).toBeNull();
    await control.start();
    expect(control.challenge()).not.toBeNull();
    // A second trigger (the 12 h renewal check) while the order is pending starts nothing.
    await vi.advanceTimersByTimeAsync(12 * HOUR);
    expect(issuer.calls).toBe(1);
    const issued = next('cert_issued');
    release();
    await issued;
    expect(control.challenge()).toBeNull();
    expect(control.serving()).not.toBeNull();
    expect(issuer.calls).toBe(1);
    control.stop();
  });
});

describe('prefixedDuplex (PAN-5491 W-7)', () => {
  it('yields the initial bytes, then the socket bytes, and writes through', async () => {
    vi.useRealTimers();
    const [socketSide, far] = duplexPair();
    const duplex = prefixedDuplex(Buffer.from('hello '), socketSide);
    const chunks: Buffer[] = [];
    duplex.on('data', (chunk: Buffer) => chunks.push(chunk));
    const ended = new Promise<void>((resolve) => duplex.once('end', () => resolve()));
    far.write('world');
    far.end('!');
    await ended;
    expect(Buffer.concat(chunks).toString()).toBe('hello world!');

    const received: Buffer[] = [];
    far.on('data', (chunk: Buffer) => received.push(chunk));
    await new Promise<void>((resolve) => duplex.write('back', () => resolve()));
    expect(Buffer.concat(received).toString()).toBe('back');
  });
});
