/**
 * The persisted delegation ledger of the integration intake (PAN-6146 WI-4, FR-5).
 *
 * Holds the PAN-6506 `DelegationLedger` (dedupe keys and audit), the machine-level intake rejections
 * (D-6) and the requests the intake recorded instead of running (D-9) in
 * `${OVERDECK_HOME}/integrations/delegation-ledger.json`, so a redelivery after a dashboard restart is
 * still a duplicate.
 *
 * Commit rule (D-17): `apply`, `reject` and `record` compute the next state, write it, and replace the
 * in-memory state only after the file is renamed into place, so a failed write leaves the event
 * unclaimed and its redelivery runs. `release` (D-4) drops the key from memory first, then writes.
 * Every operation runs on one promise queue. A file that does not parse is moved aside to
 * `delegation-ledger.json.corrupt-<ms>` (D-12). Each write keeps at most 5000 ledger audit entries,
 * 1000 intake rejections (no older than 48 h) and 100 recorded requests, newest kept (D-13).
 *
 * The file holds ids, outcomes and tracker refs only: never a body, a text, a name or a token (D-15).
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  applyDelegation,
  DELEGATION_DEDUPE_MS,
  EMPTY_DELEGATION_LEDGER,
  type DelegationDecodeResult,
  type DelegationEffect,
  type DelegationLedger,
  type DelegationProvider,
  type DelegationSubjectTracker,
  type InboundDelegationAction,
} from '@overdeck/contracts';
import { getOverdeckHome } from '../../../lib/paths.js';

export const DELEGATION_LEDGER_FILENAME = 'integrations/delegation-ledger.json';
export const LEDGER_AUDIT_MAX = 5000;
export const INTAKE_AUDIT_MAX = 1000;
export const RECORDED_REQUESTS_MAX = 100;

export type IntakeRejectionCode = 'unopenable' | 'unknown_provider' | 'stale' | 'unknown_install' | 'wrong_machine' | 'cache_unavailable';

export interface IntakeRejection {
  readonly at: number;
  readonly deliveryId: string;
  readonly code: IntakeRejectionCode;
}

/** A request the intake recorded instead of running: ids, action and the subject's tracker ref, never text. */
export interface RecordedRequest {
  readonly at: number;
  readonly deliveryId: string;
  readonly provider: DelegationProvider;
  readonly installationId: string;
  readonly action: InboundDelegationAction;
  readonly disposition: 'run' | 'dashboard';
  readonly actorId: string;
  readonly subject: { readonly tracker: DelegationSubjectTracker; readonly ref: string; readonly url: string | null } | null;
}

export interface DelegationLedgerFile {
  readonly v: 1;
  readonly ledger: DelegationLedger;
  readonly intakeAudit: readonly IntakeRejection[];
  readonly requests: readonly RecordedRequest[];
}

const EMPTY_FILE: DelegationLedgerFile = { v: 1, ledger: EMPTY_DELEGATION_LEDGER, intakeAudit: [], requests: [] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The parsed file, or null when it is not a version-1 ledger file. */
function fileOf(value: unknown): DelegationLedgerFile | null {
  if (!isObject(value) || value['v'] !== 1) return null;
  const ledger = value['ledger'];
  if (!isObject(ledger) || !isObject(ledger['seen']) || !Array.isArray(ledger['audit'])) return null;
  const seen: Record<string, number> = {};
  for (const [key, at] of Object.entries(ledger['seen'])) if (typeof at === 'number') seen[key] = at;
  return {
    v: 1,
    ledger: { seen, audit: ledger['audit'] as DelegationLedger['audit'] },
    intakeAudit: Array.isArray(value['intakeAudit']) ? (value['intakeAudit'] as IntakeRejection[]) : [],
    requests: Array.isArray(value['requests']) ? (value['requests'] as RecordedRequest[]) : [],
  };
}

/** Caps every list (newest kept) and, when `now` is known, drops intake rejections older than 48 h (D-13). */
function bounded(file: DelegationLedgerFile, now: number | null): DelegationLedgerFile {
  const intakeAudit = now === null ? file.intakeAudit : file.intakeAudit.filter((entry) => entry.at > now - DELEGATION_DEDUPE_MS);
  return {
    v: 1,
    ledger: { seen: file.ledger.seen, audit: file.ledger.audit.slice(-LEDGER_AUDIT_MAX) },
    intakeAudit: intakeAudit.slice(-INTAKE_AUDIT_MAX),
    requests: file.requests.slice(-RECORDED_REQUESTS_MAX),
  };
}

export class IntegrationLedgerStore {
  private state: DelegationLedgerFile | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: () => string = () => join(getOverdeckHome(), DELEGATION_LEDGER_FILENAME)) {}

  /** `applyDelegation` and persist. Resolves with the effects after the file is renamed into place. */
  apply(result: DelegationDecodeResult, now: number): Promise<readonly DelegationEffect[]> {
    return this.enqueue(async () => {
      const current = await this.load();
      const applied = applyDelegation(current.ledger, result, now);
      await this.commit(bounded({ ...current, ledger: applied.ledger }, now));
      return applied.effects;
    });
  }

  /** Removes `key` from `seen` so a redelivery runs again (D-4); audit entries stay. Memory first, then the file. */
  release(key: string): Promise<void> {
    return this.enqueue(async () => {
      const current = await this.load();
      const seen = { ...current.ledger.seen };
      delete seen[key];
      const next = bounded({ ...current, ledger: { seen, audit: current.ledger.audit } }, null);
      this.state = next;
      await this.write(next);
    });
  }

  reject(rejection: IntakeRejection): Promise<void> {
    return this.enqueue(async () => {
      const current = await this.load();
      await this.commit(bounded({ ...current, intakeAudit: [...current.intakeAudit, rejection] }, rejection.at));
    });
  }

  record(request: RecordedRequest): Promise<void> {
    return this.enqueue(async () => {
      const current = await this.load();
      await this.commit(bounded({ ...current, requests: [...current.requests, request] }, request.at));
    });
  }

  snapshot(): Promise<DelegationLedgerFile> {
    return this.enqueue(() => this.load());
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<DelegationLedgerFile> {
    if (this.state) return this.state;
    const path = this.path();
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      // Only a missing file starts empty. Any other read error (EACCES, EIO, ENOTDIR) rejects without
      // caching, so a later write never replaces a ledger this process could not read.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.state = EMPTY_FILE;
      return this.state;
    }
    let parsed: DelegationLedgerFile | null = null;
    try {
      parsed = fileOf(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      const aside = `${path}.corrupt-${Date.now()}`;
      await rename(path, aside).catch(() => undefined);
      console.warn(`[integrations] delegation ledger was unreadable; moved it to ${aside} and started empty`);
      parsed = EMPTY_FILE;
    }
    this.state = parsed;
    return this.state;
  }

  /** Writes `next`, then makes it the in-memory state (D-17). */
  private async commit(next: DelegationLedgerFile): Promise<void> {
    await this.write(next);
    this.state = next;
  }

  private async write(file: DelegationLedgerFile): Promise<void> {
    const path = this.path();
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(file)}\n`, { mode: 0o600 });
      await rename(temp, path);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }
}

let current: IntegrationLedgerStore | null = null;

/** PAN-6528 D-2: the booted store the intake writes to, so the management routes read the same in-memory state. */
export function setIntegrationLedger(v: IntegrationLedgerStore | null): void {
  current = v;
}

export function currentIntegrationLedger(): IntegrationLedgerStore | null {
  return current;
}
