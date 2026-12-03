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
 * Log lines carry the hostname, state, expiry and error code, never key material.
 */
import tls from 'node:tls';

import type { CertificateAuthority, CertificateAuthorityErrorCode, ChallengeResponder } from './acme.js';
import { CertificateAuthorityError } from './acme.js';
import {
  inspectCertificate,
  loadRelayCertificate,
  readIssuedCertificates,
  recordIssuedCertificate,
  saveRelayCertificate,
  type StoredCertificate,
} from './cert-store.js';
import type { RelayCertificateSlot } from './tls-ingress.js';

export const RENEWAL_CHECK_MS = 12 * 60 * 60 * 1000;
export const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;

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

export interface RelayCertificateManagerDeps {
  hostname: string;
  /** relayCertDir() */
  dir: string;
  slot: RelayCertificateSlot;
  /** CA id of the configured directory (D-4 rule 2). */
  authorityId: string;
  loadAuthority: () => Promise<CertificateAuthority>;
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
  /** Serial of the context last written to the slot; undefined until the first check. */
  private servingSerial: string | null | undefined = undefined;
  private serving: StoredCertificate | null = null;
  private ordering = false;
  private orderToken = 0;
  private error: RelayCertificateStatus['error'] = null;
  private checkTimer: ReturnType<typeof setTimeout> | null = null;
  private subscribedTo: Promise<void> | null = null;

  constructor(deps: RelayCertificateManagerDeps) {
    this.deps = deps;
    this.log = deps.log ?? ((line) => console.warn(`[mcp-relay] ${line}`));
  }

  /** Load and apply the stored certificate, arm the 12-hour check, then check. */
  async start(): Promise<void> {
    if (this.stopped) return;
    this.armCheckTimer();
    await this.check();
  }

  async check(): Promise<void> {
    if (this.stopped) return;
    const { dir, hostname, authorityId } = this.deps;
    const stored = await loadRelayCertificate(dir, hostname, Date.now());
    const issued = await readIssuedCertificates(dir);
    if (this.stopped) return;
    this.apply(stored);

    const due =
      stored === null ||
      renewalDue(stored, Date.now()) ||
      !issued.some((entry) => entry.serial === stored.serial && entry.ca === authorityId);
    if (!due) return;

    if (activeOrder !== null) {
      this.subscribe(activeOrder);
      return;
    }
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
    this.checkTimer = null;
    this.deps.slot.setChallenge(null);
  }

  status(): RelayCertificateStatus {
    let state: RelayCertificateStatus['state'] = 'none';
    if (this.ordering) state = 'ordering';
    else if (this.serving !== null) state = 'valid';
    return {
      state,
      expiresAt: this.serving === null ? null : new Date(this.serving.notAfter).toISOString(),
      nextAttemptAt: null,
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
    this.ordering = true;
    this.log('cert=ordering');
    try {
      const ca = await this.deps.loadAuthority();
      const pair = await ca.issue(hostname, responder);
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
      this.error = null;
      if (!this.stopped) {
        slot.setServing(facts.context);
        this.servingSerial = facts.serial;
        this.serving = facts;
        this.log(`cert=issued expiresAt=${new Date(facts.notAfter).toISOString()}`);
      }
    } catch (error) {
      this.onFailure(error);
    } finally {
      this.ordering = false;
      if (this.owns(token)) slot.setChallenge(null);
    }
  }

  private onFailure(error: unknown): void {
    const code = error instanceof CertificateAuthorityError || error instanceof OrderFailure ? error.code : 'order_failed';
    const message = errorMessage(error);
    this.error = { code, message };
    this.log(`cert=failed code=${code} message=${message}`);
  }
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_CHARS);
}
