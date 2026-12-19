/**
 * PAN-5496 W-3 (FR-1, FR-2, FR-3, FR-6, FR-7, D-1, D-3, D-8, D-12): one Certificate
 * Transparency run for the relay hostname.
 *
 * Overdeck controls the `mcp.overdeck.ai` zone, so it could obtain a certificate for a
 * user's relay hostname and decrypt that user's MCP traffic. Every public certificate is
 * logged in CT, so `runCtCheck` asks crt.sh for the hostname and for the zone wildcard
 * (an exact-name query never returns a wildcard certificate) and flags every logged
 * certificate whose serial this machine did not record in `issued.json`. Each unknown
 * certificate is persisted in `ct-watch.json` and produces one `error` activity entry,
 * ever. A failed lookup changes nothing on disk and emits nothing.
 *
 * W-4 adds `RelayCtWatch`, which runs that check once a day while the relay service
 * runs, and `createDefaultRelayCtWatch`, the production factory.
 */
import { emitActivityEntryOnce, type ActivityEmitOutcome, type EmitActivityOptions } from '../../activity-logger.js';
import { readIssuedCertificates, relayCertDir } from './cert-store.js';
import { lookupCtLog, normalizeSerial, zoneWildcard, type CtLogEntry, type CtLookup } from './ct-log.js';
import { ctStateAlert, readCtWatchState, writeCtWatchState, type CtUnknownCertificate } from './ct-state.js';

export interface CtWatchDeps {
  hostname: string;
  /** The relay certificate directory (`relayCertDir()`). */
  dir: string;
  lookup: (name: string) => Promise<CtLookup>;
  emit: (entry: EmitActivityOptions & { id: string }) => Promise<ActivityEmitOutcome>;
  /** Default: `console.warn('[mcp-relay] ' + line)`. */
  log?: (line: string) => void;
  now?: () => number;
}

export type CtRunResult = 'clean' | 'alert' | 'failed';

function defaultLog(line: string): void {
  console.warn(`[mcp-relay] ${line}`);
}

/** D-8: the activity entry for one unknown certificate; the id makes it appear once. */
function activityEntry(hostname: string, cert: CtUnknownCertificate): EmitActivityOptions & { id: string } {
  const { serial, issuer, names, notBefore, notAfter, crtShId } = cert;
  return {
    id: `mcp-relay-ct:${hostname}:${serial}`,
    source: 'dashboard',
    level: 'error',
    audience: 'feed',
    message: `Certificate Transparency shows a certificate for ${hostname} that this machine did not request`,
    details: JSON.stringify({ hostname, serial, issuer, names, notBefore, notAfter, crtShId }),
    link: '/settings/anywhere',
    desktop: true,
  };
}

/** FR-1/FR-2: both lookups, merged and filtered to rows naming the hostname or the zone wildcard. */
async function loggedCertificates(deps: CtWatchDeps, log: (line: string) => void): Promise<CtLogEntry[] | null> {
  const { hostname } = deps;
  const wildcard = zoneWildcard(hostname);
  const bySerial = new Map<string, CtLogEntry>();
  for (const name of [hostname, wildcard]) {
    const answer = await deps.lookup(name);
    if (!answer.ok) {
      log(`ct=failed reason=${answer.reason}`);
      return null;
    }
    for (const entry of answer.entries) {
      const serial = normalizeSerial(entry.serial);
      if (!bySerial.has(serial)) bySerial.set(serial, { ...entry, serial });
    }
  }
  return [...bySerial.values()].filter((entry) => entry.names.includes(hostname) || entry.names.includes(wildcard));
}

export async function runCtCheck(deps: CtWatchDeps): Promise<CtRunResult> {
  const { hostname, dir } = deps;
  const log = deps.log ?? defaultLog;
  const now = deps.now ?? Date.now;

  // D-3: only certificates this machine obtained for this hostname are known.
  const known = new Set(
    (await readIssuedCertificates(dir)).filter((entry) => entry.hostname === hostname).map((entry) => normalizeSerial(entry.serial)),
  );
  const logged = await loggedCertificates(deps, log);
  if (logged === null) return 'failed';

  const state = await readCtWatchState(dir, hostname);
  const seen = new Set(state.unknown.map((entry) => entry.serial));
  const firstSeenAt = new Date(now()).toISOString();
  for (const entry of logged) {
    if (known.has(entry.serial) || seen.has(entry.serial)) continue;
    seen.add(entry.serial);
    state.unknown.push({ ...entry, firstSeenAt, reported: false });
  }

  for (const cert of state.unknown) {
    if (cert.reported) continue;
    const outcome = await deps.emit(activityEntry(hostname, cert));
    cert.reported = outcome === 'appended' || outcome === 'duplicate';
  }

  const checkedAt = new Date(now()).toISOString();
  try {
    await writeCtWatchState(dir, { hostname, checkedAt, unknown: state.unknown });
  } catch (error) {
    log(`ct=state-write-failed message=${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
    return 'failed';
  }

  if (ctStateAlert({ hostname, checkedAt, unknown: state.unknown }, now()) === true) {
    const live = state.unknown.filter((cert) => Date.parse(cert.notAfter) > now()).length;
    log(`ct=alert unknown=${live}`);
    return 'alert';
  }
  log('ct=clean');
  return 'clean';
}

// ---------------------------------------------------------------------------
// W-4 (FR-5, FR-6, D-6): the schedule. A tick every CT_TICK_MS reads issued.json and
// ct-watch.json and runs a check when one is due, so the due time survives restarts.

export const CT_TICK_MS = 10 * 60_000;
export const CT_FIRST_RUN_DELAY_MS = 10 * 60_000;
export const CT_CHECK_INTERVAL_MS = 24 * 60 * 60_000;
export const CT_FAILURE_RETRY_MS = 60 * 60_000;

export interface RelayCtWatchHandle {
  start(): void;
  stop(): void;
}

export type RelayCtWatchFactory = (opts: { hostname: string }) => RelayCtWatchHandle;

export class RelayCtWatch implements RelayCtWatchHandle {
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped by start() and stop(); a tick from an older generation neither schedules nor re-arms. */
  private generation = 0;
  private started = false;
  private inFlight = false;
  /** In memory only (D-6): after a restart the first due tick may retry at once. */
  private failureRetryAt = 0;
  private current: Promise<void> = Promise.resolve();

  constructor(private readonly deps: CtWatchDeps) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.generation += 1;
    this.arm(this.generation);
  }

  stop(): void {
    this.started = false;
    this.generation += 1;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Resolves once the tick that is running (if any) has finished and re-armed. */
  settled(): Promise<void> {
    return this.current;
  }

  private arm(generation: number): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      this.current = this.tick(generation).finally(() => {
        if (this.started && generation === this.generation) this.arm(generation);
      });
    }, CT_TICK_MS);
    this.timer.unref?.();
  }

  private async tick(generation: number): Promise<void> {
    if (this.inFlight) return;
    const now = (this.deps.now ?? Date.now)();
    if (now < this.failureRetryAt) return;
    this.inFlight = true;
    let result: CtRunResult | null = null;
    try {
      const { dir, hostname } = this.deps;
      const issued = (await readIssuedCertificates(dir)).filter((entry) => entry.hostname === hostname);
      if (issued.length === 0) return;
      const state = await readCtWatchState(dir, hostname);
      if (now < dueAt(state.checkedAt, issued.map((entry) => entry.obtainedAt), now)) return;
      result = await runCtCheck(this.deps);
    } catch (error) {
      (this.deps.log ?? defaultLog)(`ct=failed reason=${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
      result = 'failed';
    } finally {
      this.inFlight = false;
    }
    if (generation === this.generation && result === 'failed') this.failureRetryAt = now + CT_FAILURE_RETRY_MS;
  }
}

/** FR-5: 24 h after the last successful run, else 10 min after the first certificate was obtained. */
function dueAt(checkedAt: string | null, obtainedAt: string[], now: number): number {
  if (checkedAt !== null) return Date.parse(checkedAt) + CT_CHECK_INTERVAL_MS;
  const times = obtainedAt.map((value) => Date.parse(value)).filter((ms) => !Number.isNaN(ms));
  return times.length === 0 ? now : Math.min(...times) + CT_FIRST_RUN_DELAY_MS;
}

/** D-9: the production watch; only startAnywhere passes it, so tests never reach crt.sh. */
export const createDefaultRelayCtWatch: RelayCtWatchFactory = ({ hostname }) =>
  new RelayCtWatch({ hostname, dir: relayCertDir(), lookup: (name) => lookupCtLog(name), emit: emitActivityEntryOnce });
