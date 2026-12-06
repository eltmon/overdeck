/**
 * PAN-5493 W-4 (D-3, D-4, D-13, D-14, D-16, D-17): the relay certificate manager.
 *
 * Decides when this machine needs a certificate for its relay hostname, runs at most one
 * ACME order per dashboard process, records and stores what it gets, and fills S-C's
 * certificate slot: the challenge context only while an order runs, the serving context
 * whenever a valid certificate is on disk. Disk is the truth: every `check()` reloads
 * the stored certificate and `issued.json` before it decides.
 *
 * A stored certificate is due when its remaining lifetime is below
 * `min(30 days, lifetime / 3)`, or when `issued.json` has no entry for its serial from
 * the configured CA (a staging certificate after the directory switches back). A due
 * certificate is still served until its replacement arrives. Orders run only while the
 * tunnel is online, because TLS-ALPN-01 validation reaches the machine through it.
 *
 * W-5 (D-5, D-15): a failed order backs off 1 h, doubling to 24 h. The wait is persisted
 * in `acme-state.json` so a dashboard restart never retries early (Let's Encrypt's failed
 * authorization limit has no override). An order that has not settled after 15 minutes
 * fails as `order_timeout`; its late result is discarded.
 *
 * PAN-5495 (S-F, D-6, D-8): with a `fallback` dep (Google Trust Services), an order goes
 * to the fallback once the primary has answered `rate_limited`, or has failed three orders
 * in a row since the last success (ca-choice.ts). The first fallback order waits 60 s
 * instead of the 1 h back-off; every later failure keeps the doubling back-off. A success
 * sends the next order to the primary again, and so does a fallback `fallback_unavailable`
 * (no EAB key). A certificate whose issued.json entry names the primary or the fallback CA
 * is kept and renewed on the normal schedule; without the fallback dep only the primary's
 * certificates count, as before.
 *
 * Log lines carry the hostname, state, expiry, CA and error code, never key material.
 */
import { join } from 'node:path';
import tls from 'node:tls';

import type { McpRelayEabResult } from '../../account/client.js';
import type { CertificateAuthority, CertificateAuthorityErrorCode, ChallengeResponder, ExternalAccountKey } from './acme.js';
import {
  CertificateAuthorityError,
  loadAcmeCertificateAuthority,
  loadGtsCertificateAuthority,
  resolveAcmeDirectory,
  resolveFallbackDirectory,
} from './acme.js';
import {
  chooseAuthority,
  countersAfterFailure,
  FALLBACK_SWITCH_DELAY_MS,
  NO_CA_COUNTERS,
  type CaChoice,
  type CaCounters,
} from './ca-choice.js';
import {
  ACCOUNT_KEY_FILE,
  GTS_ACCOUNT_KEY_FILE,
  inspectCertificate,
  loadRelayCertificate,
  readAcmeState,
  readIssuedCertificates,
  recordIssuedCertificate,
  relayCertDir,
  saveRelayCertificate,
  writeAcmeState,
  type StoredCertificate,
} from './cert-store.js';
import type { RelayCertificateSlot } from './tls-ingress.js';

export const RENEWAL_CHECK_MS = 12 * 60 * 60 * 1000;
export const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;
export const ORDER_TIMEOUT_MS = 15 * 60_000;

const HOUR_MS = 60 * 60 * 1000;

const MAX_ERROR_CHARS = 200;

export type RelayCertificateErrorCode = CertificateAuthorityErrorCode | 'order_timeout' | 'store_failed';

export interface RelayCertificateStatus {
  state: 'none' | 'valid' | 'ordering' | 'waiting';
  /** ISO notAfter of the serving certificate. */
  expiresAt: string | null;
  /** ISO retryAt while a back-off is pending. */
  nextAttemptAt: string | null;
  error: { code: RelayCertificateErrorCode; message: string } | null;
}

/** D-4 rule 1: remaining lifetime below min(30 days, lifetime / 3). */
export function renewalDue(cert: { notBefore: number; notAfter: number }, now: number): boolean {
  const threshold = Math.min(RENEW_BEFORE_MS, (cert.notAfter - cert.notBefore) / 3);
  return cert.notAfter - now < threshold;
}

/** D-5: 1 h after the first failure, doubling, at most 24 h. */
export function backoffMs(failures: number): number {
  return Math.min(HOUR_MS * 2 ** Math.max(0, failures - 1), 24 * HOUR_MS);
}

export interface RelayCertificateManagerDeps {
  hostname: string;
  /** relayCertDir() */
  dir: string;
  slot: RelayCertificateSlot;
  /** CA id of the configured directory (D-4 rule 2). */
  authorityId: string;
  loadAuthority: () => Promise<CertificateAuthority>;
  /** The fallback CA (PAN-5495); omitted, every order goes to the primary. */
  fallback?: { authorityId: string; loadAuthority: () => Promise<CertificateAuthority> };
  isTunnelOnline: () => boolean;
  /** Default: console.warn(`[mcp-relay] ${line}`). */
  log?: (line: string) => void;
}

class OrderFailure extends Error {
  constructor(readonly code: RelayCertificateErrorCode, message: string) {
    super(message);
    this.name = 'OrderFailure';
  }
}

/** D-13: the one order running in this process, across managers. */
let activeOrder: Promise<void> | null = null;

/** Test-only: forget the module-level single-flight order. */
export function _resetRelayCertificateOrdersForTests(): void {
  activeOrder = null;
}

export class RelayCertificateManager {
  private readonly deps: RelayCertificateManagerDeps;
  private readonly log: (line: string) => void;
  private stopped = false;
  /** False until start() has restored acme-state.json, so an early check cannot skip a persisted wait. */
  private restored = false;
  /** Serial of the context last written to the slot; undefined until the first check. */
  private servingSerial: string | null | undefined = undefined;
  private serving: StoredCertificate | null = null;
  private ordering = false;
  private orderToken = 0;
  private error: RelayCertificateStatus['error'] = null;
  private checkTimer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private counters: CaCounters = NO_CA_COUNTERS;
  private retryAt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private subscribedTo: Promise<void> | null = null;

  constructor(deps: RelayCertificateManagerDeps) {
    this.deps = deps;
    this.log = deps.log ?? ((line) => console.warn(`[mcp-relay] ${line}`));
  }

  /** Restore the back-off, arm the 12-hour check, then check (which applies the stored certificate). */
  async start(): Promise<void> {
    if (this.stopped) return;
    const state = await readAcmeState(this.deps.dir);
    if (this.stopped) return;
    if (state?.hostname === this.deps.hostname) {
      this.failures = state.failures;
      this.counters = { primaryFailures: state.primaryFailures, primaryRateLimited: state.primaryRateLimited };
      if (state.retryAt > Date.now()) this.armRetry(state.retryAt);
    }
    this.restored = true;
    this.armCheckTimer();
    await this.check();
  }

  async check(): Promise<void> {
    if (this.stopped || !this.restored) return;
    const { dir, hostname, authorityId } = this.deps;
    const stored = await loadRelayCertificate(dir, hostname, Date.now());
    const issued = await readIssuedCertificates(dir);
    if (this.stopped) return;
    this.apply(stored);

    const due =
      stored === null ||
      renewalDue(stored, Date.now()) ||
      !issued.some((entry) => entry.serial === stored.serial && (entry.ca === authorityId || entry.ca === this.deps.fallback?.authorityId));
    if (!due) return;

    if (activeOrder !== null) {
      this.subscribe(activeOrder);
      return;
    }
    if (this.retryTimer !== null) return;
    if (!this.deps.isTunnelOnline()) return;

    // Claim the single-flight slot synchronously: no await between the test and the set.
    const order = this.runOrder();
    activeOrder = order;
    void order.finally(() => {
      if (activeOrder === order) activeOrder = null;
    });
    await order;
  }

  stop(): void {
    this.stopped = true;
    if (this.checkTimer !== null) clearTimeout(this.checkTimer);
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.checkTimer = null;
    this.retryTimer = null;
    this.deps.slot.setChallenge(null);
  }

  status(): RelayCertificateStatus {
    let state: RelayCertificateStatus['state'] = 'none';
    if (this.ordering) state = 'ordering';
    else if (this.retryTimer !== null) state = 'waiting';
    else if (this.serving !== null) state = 'valid';
    return {
      state,
      expiresAt: this.serving === null ? null : new Date(this.serving.notAfter).toISOString(),
      nextAttemptAt: this.retryTimer === null ? null : new Date(this.retryAt).toISOString(),
      error: this.error,
    };
  }

  private apply(stored: StoredCertificate | null): void {
    const serial = stored?.serial ?? null;
    if (serial === this.servingSerial) return;
    this.deps.slot.setServing(stored?.context ?? null);
    this.servingSerial = serial;
    this.serving = stored;
    if (stored !== null) this.log(`cert=loaded expiresAt=${new Date(stored.notAfter).toISOString()}`);
  }

  /** Another manager's order is running: check again once it settles. */
  private subscribe(order: Promise<void>): void {
    if (this.subscribedTo === order) return;
    this.subscribedTo = order;
    void order.finally(() => {
      if (this.subscribedTo === order) this.subscribedTo = null;
      if (!this.stopped) void this.check();
    });
  }

  private armCheckTimer(): void {
    this.checkTimer = setTimeout(() => {
      if (this.stopped) return;
      this.armCheckTimer();
      void this.check();
    }, RENEWAL_CHECK_MS);
    this.checkTimer.unref?.();
  }

  private armRetry(retryAt: number): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryAt = retryAt;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.check();
    }, Math.max(0, retryAt - Date.now()));
    this.retryTimer.unref?.();
  }

  /** D-15: settle with `order_timeout` when the order outlives ORDER_TIMEOUT_MS. */
  private async withWatchdog<T>(work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new OrderFailure('order_timeout', `the order did not settle within ${ORDER_TIMEOUT_MS / 60_000} minutes`)),
        ORDER_TIMEOUT_MS,
      );
      timer.unref?.();
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** True while `token` names the order this manager is running and it is not stopped. */
  private owns(token: number): boolean {
    return !this.stopped && this.orderToken === token;
  }

  private async runOrder(): Promise<void> {
    const { hostname, dir, slot } = this.deps;
    const token = ++this.orderToken;
    const responder: ChallengeResponder = {
      set: (keyPem, certPem) => {
        if (this.owns(token)) slot.setChallenge(tls.createSecureContext({ key: keyPem, cert: certPem }));
      },
      clear: () => {
        if (this.owns(token)) slot.setChallenge(null);
      },
    };
    const fallback = this.deps.fallback;
    const choice: CaChoice = chooseAuthority(this.counters, fallback !== undefined);
    this.ordering = true;
    this.log(`cert=ordering ca=${choice}`);
    try {
      const { ca, pair } = await this.withWatchdog(
        (async () => {
          const authority = await (choice === 'fallback' && fallback ? fallback.loadAuthority() : this.deps.loadAuthority());
          return { ca: authority, pair: await authority.issue(hostname, responder) };
        })(),
      );
      const facts = inspectCertificate(pair.keyPem, pair.certPem, hostname);
      if (facts === null) throw new OrderFailure('order_failed', `the issued certificate does not cover ${hostname}`);
      try {
        // D-6: record the serial before the files are replaced.
        await recordIssuedCertificate(dir, {
          hostname,
          serial: facts.serial,
          notBefore: new Date(facts.notBefore).toISOString(),
          notAfter: new Date(facts.notAfter).toISOString(),
          ca: ca.id,
          obtainedAt: new Date().toISOString(),
        });
        await saveRelayCertificate(dir, pair.keyPem, pair.certPem);
      } catch (error) {
        throw new OrderFailure('store_failed', errorMessage(error));
      }
      this.failures = 0;
      this.counters = NO_CA_COUNTERS;
      this.error = null;
      await writeAcmeState(dir, null).catch((error: unknown) => this.log(`cert=state-write-failed message=${errorMessage(error)}`));
      if (!this.stopped) {
        slot.setServing(facts.context);
        this.servingSerial = facts.serial;
        this.serving = facts;
        this.log(`cert=issued expiresAt=${new Date(facts.notAfter).toISOString()} ca=${ca.id}`);
      }
    } catch (error) {
      if (error instanceof OrderFailure && error.code === 'order_timeout') {
        // The hung order is no longer current: its responder and late result do nothing.
        if (!this.stopped) slot.setChallenge(null);
        this.orderToken += 1;
      }
      await this.onFailure(error, choice);
    } finally {
      this.ordering = false;
      if (this.owns(token)) slot.setChallenge(null);
    }
  }

  /**
   * D-5: count the failure, persist the wait, and arm the retry. PAN-5495 D-6: update the CA
   * counters; when this primary failure is the one that switches to the fallback, wait only
   * FALLBACK_SWITCH_DELAY_MS.
   */
  private async onFailure(error: unknown, attempted: CaChoice): Promise<void> {
    const { dir, hostname } = this.deps;
    const code = error instanceof CertificateAuthorityError || error instanceof OrderFailure ? error.code : 'order_failed';
    const message = errorMessage(error);
    this.failures += 1;
    const next = countersAfterFailure(this.counters, attempted, code);
    this.counters = next;
    const switching = attempted === 'primary' && chooseAuthority(next, this.deps.fallback !== undefined) === 'fallback';
    const retryAt = Date.now() + (switching ? FALLBACK_SWITCH_DELAY_MS : backoffMs(this.failures));
    this.error = { code, message };
    await writeAcmeState(dir, { hostname, failures: this.failures, retryAt, ...next }).catch((writeError: unknown) =>
      this.log(`cert=state-write-failed message=${errorMessage(writeError)}`),
    );
    this.log(`cert=failed code=${code} ca=${attempted} retryAt=${new Date(retryAt).toISOString()} message=${message}`);
    if (!this.stopped) this.armRetry(retryAt);
  }
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_CHARS);
}

/** What the relay service needs from a certificate manager (W-6). */
export interface RelayCertificates {
  start(): Promise<void>;
  check(): Promise<void>;
  stop(): void;
  status(): RelayCertificateStatus;
}

export type RelayCertificatesFactory = (opts: {
  hostname: string;
  slot: RelayCertificateSlot;
  isTunnelOnline: () => boolean;
  /** PAN-5495 D-14: one GTS EAB key from the signed-in overdeck.ai account. Never log the result. */
  fetchEab: () => Promise<McpRelayEabResult>;
}) => RelayCertificates;

function unavailable(detail: string): CertificateAuthorityError {
  return new CertificateAuthorityError('fallback_unavailable', `Google Trust Services is unavailable: ${detail}`.slice(0, MAX_ERROR_CHARS));
}

/**
 * PAN-5495 D-9: turn the account client's answer into the GTS authority's EAB key, or a
 * `fallback_unavailable` error whose message is safe to show in Settings (never a token or key).
 */
export function eabFetcher(fetchEab: () => Promise<McpRelayEabResult>): () => Promise<ExternalAccountKey> {
  return async () => {
    const result = await fetchEab();
    if (result.ok) return { keyId: result.keyId, hmacKey: result.hmacKey };
    switch (result.kind) {
      case 'relay_addon_required':
        throw new CertificateAuthorityError('fallback_unavailable', result.message.slice(0, MAX_ERROR_CHARS));
      case 'unauthorized':
        throw unavailable(`sign in to overdeck.ai (${result.error})`);
      case 'refused':
        throw unavailable(result.error);
      case 'unreachable':
        throw unavailable(result.detail);
    }
  };
}

/** The production factory `startAnywhere` passes; never pass it in a test (it orders from a real CA). */
export const createDefaultRelayCertificates: RelayCertificatesFactory = ({ hostname, slot, isTunnelOnline, fetchEab }) => {
  const dir = relayCertDir();
  const directory = resolveAcmeDirectory(process.env);
  const fallback = resolveFallbackDirectory(process.env);
  return new RelayCertificateManager({
    hostname,
    slot,
    isTunnelOnline,
    dir,
    authorityId: directory.ok ? directory.id : 'invalid-directory',
    loadAuthority: () => loadAcmeCertificateAuthority({ env: process.env, accountKeyPath: join(dir, ACCOUNT_KEY_FILE) }),
    fallback:
      fallback === null
        ? undefined
        : {
            authorityId: fallback.id,
            loadAuthority: () =>
              loadGtsCertificateAuthority({ env: process.env, accountKeyPath: join(dir, GTS_ACCOUNT_KEY_FILE), fetchEab: eabFetcher(fetchEab) }),
          },
  });
};
