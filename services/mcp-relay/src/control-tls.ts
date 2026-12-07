// PAN-5491 (PAN-5058 S-B, D-7 to D-9, FR-7): TLS for each hostname the relay
// terminates: the control host, and the gateway host when it runs (PAN-6243).
// One instance per hostname obtains its own certificate through ACME
// TLS-ALPN-01, keeps it in its own subdirectory of the volume, and renews it in
// the background. The relay never holds a key for a per-machine hostname. Until
// an instance's first certificate exists it answers only acme-tls/1 handshakes
// (D-8).

import { X509Certificate } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import type net from 'node:net';
import { dirname, join } from 'node:path';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import type { RelayLog } from './log.ts';
import type { Scheduler } from './tunnels.ts';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const RENEWAL_CHECK_MS = 12 * HOUR_MS;
export const RENEW_BEFORE_MS = 30 * DAY_MS;
const MAX_BACKOFF_MS = 24 * HOUR_MS;

/** Back-off after the nth consecutive failure: 1 h, 2 h, 4 h, 8 h, 16 h, then 24 h. */
export function backoffMs(failures: number): number {
  return Math.min(HOUR_MS * 2 ** Math.max(0, failures - 1), MAX_BACKOFF_MS);
}

/**
 * A Duplex that yields `initial` first, then the socket's remaining bytes. The
 * dispatcher has already read the ClientHello, and a TLSSocket over a raw
 * net.Socket reads the native handle and could skip unshifted bytes, so TLS is
 * layered over this instead.
 */
export function prefixedDuplex(initial: Buffer, socket: net.Socket | Duplex): Duplex {
  let socketEnded = false;
  const duplex = new Duplex({
    read() {
      socket.resume();
    },
    write(chunk: Buffer, _encoding, callback) {
      socket.write(chunk, callback);
    },
    final(callback) {
      socket.end(callback);
    },
    destroy(error, callback) {
      socket.destroy(error ?? undefined);
      callback(error);
    },
  });
  if (initial.length > 0) duplex.push(initial);
  socket.on('data', (chunk: Buffer) => {
    if (!duplex.push(chunk)) socket.pause();
  });
  socket.on('end', () => {
    socketEnded = true;
    duplex.push(null);
  });
  socket.on('error', (error) => duplex.destroy(error));
  socket.on('close', () => {
    if (!socketEnded) duplex.destroy();
  });
  return duplex;
}

/** Writes `<path>.tmp` (file 0600 in a 0700 directory) and returns its path; the caller renames it into place. */
async function stageSecretFile(path: string, data: string): Promise<string> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const tmp = `${path}.tmp`;
  await writeFile(tmp, data, { mode: 0o600 });
  await chmod(tmp, 0o600);
  return tmp;
}

/** Writes a secret: directory 0700, file 0600, through a `.tmp` sibling and a rename. */
export async function writeSecretFile(path: string, data: string): Promise<void> {
  await rename(await stageSecretFile(path, data), path);
}

/**
 * Replaces a key and certificate as one generation: both new files are fully
 * written before either is renamed into place, so a failed write leaves the old
 * pair intact. Only a crash between the two renames can leave a mismatched
 * pair, which loads as missing and costs one new order.
 */
async function writeSecretPair(keyPath: string, keyPem: string, certPath: string, certPem: string): Promise<void> {
  const keyTmp = await stageSecretFile(keyPath, keyPem);
  const certTmp = await stageSecretFile(certPath, certPem);
  await rename(keyTmp, keyPath);
  await rename(certTmp, certPath);
}

export interface ChallengeStore {
  set(keyPem: string, certPem: string): void;
  clear(): void;
}

export interface ControlCertIssuer {
  issue(hostname: string, challenges: ChallengeStore): Promise<{ keyPem: string; certPem: string }>;
}

export interface ControlCertSource {
  serving(): tls.SecureContext | null;
  challenge(): tls.SecureContext | null;
  start(): Promise<void>;
  stop(): void;
}

/** A fixed certificate with no ACME: for tests and S-E's loopback relay. */
export function fixedControlCert(keyPem: string, certPem: string): ControlCertSource {
  const context = tls.createSecureContext({ key: keyPem, cert: certPem });
  return {
    serving: () => context,
    challenge: () => null,
    start: async () => {},
    stop: () => {},
  };
}

interface LoadedCert {
  readonly context: tls.SecureContext;
  readonly expiresAt: number;
}

/** A key/cert pair for `hostname`, or null when the pair does not parse, match or cover it. */
function loadPair(keyPem: string, certPem: string, hostname: string): LoadedCert | null {
  try {
    const cert = new X509Certificate(certPem);
    if (cert.checkHost(hostname) === undefined) return null;
    const expiresAt = Date.parse(cert.validTo);
    if (Number.isNaN(expiresAt)) return null;
    return { context: tls.createSecureContext({ key: keyPem, cert: certPem }), expiresAt };
  } catch {
    return null;
  }
}

export class ControlTls implements ControlCertSource {
  private readonly dir: string;
  private readonly hostname: string;
  private readonly issuer: ControlCertIssuer;
  private readonly scheduler: Scheduler;
  private readonly log: RelayLog;
  private current: LoadedCert | null = null;
  private challengeContext: tls.SecureContext | null = null;
  private inFlight = false;
  private failures = 0;
  private retryTimer: unknown = undefined;
  private checkTimer: unknown = undefined;
  private stopped = false;

  /** `subdir` (default 'control') holds this hostname's key.pem and cert.pem under `dataDir`. */
  constructor(opts: {
    dataDir: string;
    hostname: string;
    subdir?: string;
    issuer: ControlCertIssuer;
    scheduler: Scheduler;
    log: RelayLog;
  }) {
    this.dir = join(opts.dataDir, opts.subdir ?? 'control');
    this.hostname = opts.hostname;
    this.issuer = opts.issuer;
    this.scheduler = opts.scheduler;
    this.log = opts.log;
  }

  serving(): tls.SecureContext | null {
    return this.current?.context ?? null;
  }

  challenge(): tls.SecureContext | null {
    return this.challengeContext;
  }

  /** Loads the stored certificate and starts the renewal loop; never waits for an order. */
  async start(): Promise<void> {
    this.stopped = false;
    const stored = await this.readStored();
    if (stored !== null) {
      this.current = stored;
      this.log('cert_loaded', { hostname: this.hostname, expiresAt: new Date(stored.expiresAt).toISOString() });
    }
    this.scheduleCheck();
    this.check();
  }

  stop(): void {
    this.stopped = true;
    this.scheduler.clearTimeout(this.checkTimer);
    this.scheduler.clearTimeout(this.retryTimer);
    this.checkTimer = undefined;
    this.retryTimer = undefined;
  }

  private async readStored(): Promise<LoadedCert | null> {
    try {
      const [keyPem, certPem] = await Promise.all([
        readFile(join(this.dir, 'key.pem'), 'utf8'),
        readFile(join(this.dir, 'cert.pem'), 'utf8'),
      ]);
      return loadPair(keyPem, certPem, this.hostname);
    } catch {
      return null;
    }
  }

  private scheduleCheck(): void {
    this.scheduler.clearTimeout(this.checkTimer);
    this.checkTimer = this.scheduler.setTimeout(() => {
      if (this.stopped) return;
      this.scheduleCheck();
      this.check();
    }, RENEWAL_CHECK_MS);
  }

  /** Starts an order when none is in flight, no back-off is pending, and the certificate is missing or near expiry. */
  private check(): void {
    if (this.stopped || this.inFlight || this.retryTimer !== undefined) return;
    if (this.current !== null && this.current.expiresAt - this.scheduler.now() >= RENEW_BEFORE_MS) return;
    void this.order();
  }

  private async order(): Promise<void> {
    this.inFlight = true;
    const store: ChallengeStore = {
      set: (keyPem, certPem) => {
        this.challengeContext = tls.createSecureContext({ key: keyPem, cert: certPem });
      },
      clear: () => {
        this.challengeContext = null;
      },
    };
    try {
      const issued = await this.issuer.issue(this.hostname, store);
      const loaded = loadPair(issued.keyPem, issued.certPem, this.hostname);
      if (loaded === null) throw new Error(`issued certificate does not cover ${this.hostname}`);
      await writeSecretPair(join(this.dir, 'key.pem'), issued.keyPem, join(this.dir, 'cert.pem'), issued.certPem);
      this.current = loaded;
      this.failures = 0;
      this.log('cert_issued', { hostname: this.hostname, expiresAt: new Date(loaded.expiresAt).toISOString() });
    } catch (error) {
      this.failures += 1;
      const message = error instanceof Error ? error.message : String(error);
      this.log('cert_failed', { hostname: this.hostname, outcome: message.slice(0, 200) });
      if (!this.stopped) {
        this.retryTimer = this.scheduler.setTimeout(() => {
          this.retryTimer = undefined;
          this.check();
        }, backoffMs(this.failures));
      }
    } finally {
      this.challengeContext = null;
      this.inFlight = false;
    }
  }
}
