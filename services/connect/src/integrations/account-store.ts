/**
 * The account Durable Object's side of the integration intake (PRD PAN-6140 WI-7, section 7.1,
 * D-6140-2). Web APIs only; directory.ts only dispatches here.
 *
 * Its tables: `integration_installs` (which provider workspaces this account owns, for listing and
 * teardown), `integration_removals` (PAN-7695, below), `integration_states` (pending OAuth installs, single
 * use, 15 minutes) and `integration_events` (held sealed events; WI-8 fills it). The install record, tokens and allowlist
 * live only in each workspace's IntegrationInstall DO (install.ts), so nothing is stored twice.
 *
 * Machines reach this through the `integration-*` request frames (`handleIntegrationRequest`); the
 * OAuth routes and the install DOs reach it through the internal paths (`handleIntegrationInternal`).
 * Held events (WI-8, D-6140-8) follow the inbox: sealed to the target machine's key, sent live or
 * after its `welcome`, removed on `integration-ack`, re-sent after `integration-nack`, and expired
 * after 24 hours, when a held `created` event is reported to Linear through the install DO (D-6140-9).
 * There is no plan check on any of it (D-6140-18).
 *
 * PAN-6141: Slack is served beside Linear. Each request frame needs its own provider's secrets, every
 * install DO request names its provider in `HDR_PROVIDER`, and an install state only completes on its
 * own provider's routes.
 *
 * PAN-6957: every install state also has an owner row in `integration_state_owners` (a side table,
 * because `integration_states` has no migration path): the SHA-256 of the owner cookie of the browser
 * that opened the link, and whether that browser passed the overdeck.ai owner check. `peek`,
 * `identify` and `consume` need that hash and a verified owner row with it; a state that fails the
 * check is spent and answers 403 `not_owner`. A link issued before this table existed has no owner
 * row, so it fails closed.
 *
 * PAN-6924: Jira is served for sign-in only. It has no allowlist and no events, its install is usable
 * and removable only from its target machine (D-16), and removing it needs no Jira secrets (D-6).
 *
 * PAN-7672: a Google Chat install has an allowlist and events, but no machine ever gets a token for it
 * (D-5): the app's token reaches the spaces of every customer. PAN-7717: its target machine sends
 * `integration-chat` instead, and the install DO checks the call and makes it.
 *
 * PAN-7695: an index row is the only way to its install record, so it goes only after the record is
 * gone. The uninstalls of a removed machine are noted in `integration_removals` before they are tried,
 * and the alarm repeats a failed one every hour until it works or the workspace is installed again.
 */
import {
  INTEGRATION_HOLD_MS,
  INTEGRATION_MAX_PENDING,
  INTEGRATION_MAX_SEALED_BYTES,
} from '../../../../packages/contracts/src/connect.ts';
import { DELEGATION_PROVIDERS } from '../../../../packages/contracts/src/factory-bridge.ts';
import type {
  ConnectErrorCode,
  DirectoryToMachineFrame,
  IntegrationChatResult,
  IntegrationInstallView,
  IntegrationProvider,
  IntegrationTokenPayload,
  IntegrationUser,
} from '../../../../packages/contracts/src/connect.ts';
import type { IntegrationRequestFrame } from '../directory-state.ts';
import type { Deps, Env } from '../env.ts';
import { HDR_ACCOUNT_DO, HDR_PROVIDER, INSTALL_PATHS, INTERNAL, jiraInstallsOpen, parseConfig, parseGoogleChatConfig, parseJiraConfig, parseLinearConfig, parseOwnerCheckConfig, parseSlackConfig } from '../env.ts';
import { bytesToHex, hexToBytes } from '../fingerprint.ts';
import { json } from '../http.ts';
import type { InboxSql } from '../inbox.ts';
import { bytesToBase64, sha256Hex, timingSafeEqualHex } from '../inbox.ts';
import { logFrame } from '../log.ts';
import { sealTo } from '../seal.ts';

/**
 * PAN-6506 D-3: the providers this Worker serves. A machine frame naming another known provider, or a
 * served provider whose secrets are not set, is answered `integration_not_configured`.
 */
export const SERVED_INTEGRATION_PROVIDERS: readonly IntegrationProvider[] = ['linear', 'slack', 'jira', 'google-chat'];

/** PAN-6141: whether this Worker serves `provider` and holds its secrets. */
export function providerConfigured(env: Env, provider: IntegrationProvider): boolean {
  if (!SERVED_INTEGRATION_PROVIDERS.includes(provider)) return false;
  if (provider === 'jira') return parseJiraConfig(env) !== null;
  if (provider === 'google-chat') return parseGoogleChatConfig(env) !== null;
  return provider === 'slack' ? parseSlackConfig(env) !== null : parseLinearConfig(env) !== null;
}

/** How long an install link stays usable (FR-3). */
export const INTEGRATION_STATE_TTL_MS = 900_000;

/** PAN-7695 D-9: how long after a failed uninstall of a removed machine the next try comes. */
export const INTEGRATION_REMOVAL_RETRY_MS = 3_600_000;

export const INTEGRATION_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS integration_installs (
    provider TEXT NOT NULL, workspace_id TEXT NOT NULL, workspace_name TEXT NOT NULL,
    environment_id TEXT NOT NULL, installed_at INTEGER NOT NULL,
    PRIMARY KEY (provider, workspace_id))`,
  `CREATE TABLE IF NOT EXISTS integration_states (
    nonce_hash TEXT PRIMARY KEY, provider TEXT NOT NULL, environment_id TEXT NOT NULL,
    stage TEXT NOT NULL,
    installer_id TEXT, installer_name TEXT, workspace_id TEXT, workspace_name TEXT,
    expires_at INTEGER NOT NULL)`,
  // PAN-6957 D-7: the browser bound to each state (sha256 of its owner cookie) and whether it passed the owner check.
  `CREATE TABLE IF NOT EXISTS integration_state_owners (
    nonce_hash TEXT PRIMARY KEY, browser_hash TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS integration_events (
    event_id TEXT PRIMARY KEY, provider TEXT NOT NULL, workspace_id TEXT NOT NULL,
    environment_id TEXT NOT NULL, session_id TEXT NOT NULL, kind TEXT NOT NULL,
    received_at INTEGER NOT NULL, size INTEGER NOT NULL, next_attempt_at INTEGER,
    sealed BLOB NOT NULL)`,
  // PAN-7695 D-8: the installs of a removed machine whose uninstall has not worked yet; each still has its index row.
  `CREATE TABLE IF NOT EXISTS integration_removals (
    provider TEXT NOT NULL, workspace_id TEXT NOT NULL, environment_id TEXT NOT NULL,
    next_attempt_at INTEGER NOT NULL, PRIMARY KEY (provider, workspace_id))`,
];

export type IntegrationStateStage = 'new' | 'identified';

/** PAN-6957: a state op's owner answer. `not_owner` means the state was spent; `unknown` means there was none. */
export type OwnerAnswer = 'ok' | 'not_owner' | 'unknown';

interface OwnerSqlRow extends Record<string, SqlStorageValue> {
  nonce_hash: string;
  browser_hash: string;
  verified: number;
}

export interface IntegrationIndexRow {
  readonly provider: IntegrationProvider;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly environmentId: string;
  readonly installedAt: number;
}

/** A consumed install state: who started it and, once identified, who and where they approved. */
export interface ConsumedState {
  readonly environmentId: string;
  readonly installer: IntegrationUser | null;
  readonly workspaceId: string | null;
  readonly workspaceName: string | null;
}

interface StateSqlRow extends Record<string, SqlStorageValue> {
  nonce_hash: string;
  provider: string;
  environment_id: string;
  stage: string;
  installer_id: string | null;
  installer_name: string | null;
  workspace_id: string | null;
  workspace_name: string | null;
  expires_at: number;
}

/** A held integration event as delivered in an `integration-event` frame. */
export interface PendingIntegrationEvent {
  readonly eventId: string;
  readonly provider: IntegrationProvider;
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly sessionId: string;
  readonly kind: 'created' | 'prompted';
  readonly receivedAt: number;
  readonly sealed: Uint8Array;
}

/** An expired held event: Linear ids only, never content (D-6140-9). */
export interface ExpiredIntegrationEvent {
  readonly provider: IntegrationProvider;
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly sessionId: string;
}

/** D-6140-8: a nack re-sends after at least this long. */
const MIN_RETRY_SECONDS = 60;
const EVENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface EventSqlRow extends Record<string, SqlStorageValue> {
  event_id: string;
  provider: string;
  workspace_id: string;
  environment_id: string;
  session_id: string;
  kind: string;
  received_at: number;
  /** ArrayBuffer from Durable Object SQLite; the node:sqlite test shim may hand back a Uint8Array. */
  sealed: ArrayBuffer;
}

const EVENT_COLUMNS = 'event_id, provider, workspace_id, environment_id, session_id, kind, received_at, sealed';

interface InstallSqlRow extends Record<string, SqlStorageValue> {
  provider: string;
  workspace_id: string;
  workspace_name: string;
  environment_id: string;
  installed_at: number;
}

export class IntegrationAccountStore {
  constructor(
    private readonly sql: InboxSql,
    private readonly deps: Pick<Deps, 'now' | 'randomBytes'>,
  ) {
    for (const statement of INTEGRATION_SCHEMA) sql.exec(statement);
  }

  /** A fresh single-use state; only the SHA-256 of its nonce is stored. */
  async createState(provider: IntegrationProvider, environmentId: string): Promise<{ nonce: string; expiresAt: number }> {
    this.purgeStates();
    const nonce = bytesToHex(this.deps.randomBytes(16));
    const expiresAt = this.deps.now() + INTEGRATION_STATE_TTL_MS;
    this.sql.exec(
      `INSERT INTO integration_states (nonce_hash, provider, environment_id, stage, expires_at) VALUES (?, ?, ?, 'new', ?)`,
      await sha256Hex(nonce), provider, environmentId, expiresAt,
    );
    return { nonce, expiresAt };
  }

  /**
   * PAN-6957 D-10: binds a `new` state to the browser that opened the link, replacing an earlier binding and
   * resetting `verified`. False when there is no `new` state of this provider.
   */
  beginOwner(nonceHash: string, browserHash: string, provider: IntegrationProvider): boolean {
    this.purgeStates();
    if (this.stateRow(nonceHash, provider)?.stage !== 'new') return false;
    this.sql.exec('INSERT OR REPLACE INTO integration_state_owners (nonce_hash, browser_hash, verified) VALUES (?, ?, 0)', nonceHash, browserHash);
    return true;
  }

  /** PAN-6957: the browser passed the owner check. Another browser, or a state past `new`, spends the state. */
  verifyOwner(nonceHash: string, browserHash: string, provider: IntegrationProvider): OwnerAnswer {
    this.purgeStates();
    const row = this.stateRow(nonceHash, provider);
    if (!row) return 'unknown';
    const owner = this.ownerRow(nonceHash);
    if (row.stage !== 'new' || !owner || !timingSafeEqualHex(owner.browser_hash, browserHash)) {
      this.deleteState(nonceHash);
      return 'not_owner';
    }
    this.sql.exec('UPDATE integration_state_owners SET verified = 1 WHERE nonce_hash = ?', nonceHash);
    return 'ok';
  }

  /** PAN-6957: deletes the state and its owner row so the link can never finish; false when there was none. */
  spendState(nonceHash: string, provider: IntegrationProvider): boolean {
    this.purgeStates();
    if (!this.stateRow(nonceHash, provider)) return false;
    this.deleteState(nonceHash);
    return true;
  }

  /** PAN-6141: a state answers only for the provider that created it. PAN-6957: and only to its verified browser. */
  peekState(nonceHash: string, browserHash: string, stage: IntegrationStateStage, provider: IntegrationProvider = 'linear'): OwnerAnswer {
    this.purgeStates();
    const check = this.ownerCheck(nonceHash, browserHash, provider);
    if (check !== 'ok') return check;
    return this.stateRow(nonceHash, provider)?.stage === stage ? 'ok' : 'unknown';
  }

  /** Records the identified installer and workspace; only a `new` state can be identified. */
  identifyState(
    nonceHash: string,
    browserHash: string,
    installer: IntegrationUser,
    workspaceId: string,
    workspaceName: string,
    provider: IntegrationProvider = 'linear',
  ): OwnerAnswer {
    this.purgeStates();
    const check = this.ownerCheck(nonceHash, browserHash, provider);
    if (check !== 'ok') return check;
    if (this.stateRow(nonceHash, provider)?.stage !== 'new') return 'unknown';
    this.sql.exec(
      `UPDATE integration_states SET stage = 'identified', installer_id = ?, installer_name = ?, workspace_id = ?, workspace_name = ? WHERE nonce_hash = ?`,
      installer.id, installer.name, workspaceId, workspaceName, nonceHash,
    );
    return 'ok';
  }

  /**
   * Deletes the state and its owner row and returns the state; null when it is unknown, expired or another
   * provider's (which leaves it in place); `not_owner` (state spent) for a browser that did not pass the
   * owner check. Works once.
   */
  consumeState(nonceHash: string, browserHash: string, provider: IntegrationProvider = 'linear'): ConsumedState | 'not_owner' | null {
    this.purgeStates();
    const check = this.ownerCheck(nonceHash, browserHash, provider);
    if (check === 'not_owner') return 'not_owner';
    const row = this.stateRow(nonceHash, provider);
    if (check === 'unknown' || !row) return null;
    this.deleteState(nonceHash);
    return {
      environmentId: row.environment_id,
      installer: row.installer_id !== null && row.installer_name !== null ? { id: row.installer_id, name: row.installer_name } : null,
      workspaceId: row.workspace_id,
      workspaceName: row.workspace_name,
    };
  }

  /** A new install of a workspace that waits for its removal ends the wait. */
  upsertInstall(row: IntegrationIndexRow): void {
    this.sql.exec(
      `INSERT INTO integration_installs (provider, workspace_id, workspace_name, environment_id, installed_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(provider, workspace_id) DO UPDATE SET workspace_name = excluded.workspace_name,
         environment_id = excluded.environment_id, installed_at = excluded.installed_at`,
      row.provider, row.workspaceId, row.workspaceName, row.environmentId, row.installedAt,
    );
    this.settleRemoval(row.provider, row.workspaceId);
  }

  /**
   * Deletes the index row, that workspace's held events and its waiting removal. `upTo` is the `installed_at` of the
   * connection that was removed: a newer row stays, with the events received since it was made (PAN-7794).
   */
  removeInstall(provider: IntegrationProvider, workspaceId: string, upTo = Number.MAX_SAFE_INTEGER): void {
    this.sql.exec('DELETE FROM integration_installs WHERE provider = ? AND workspace_id = ? AND installed_at <= ?', provider, workspaceId, upTo);
    const newer = this.install(provider, workspaceId);
    if (newer === null) {
      this.deleteForWorkspace(provider, workspaceId);
      this.settleRemoval(provider, workspaceId);
    } else this.sql.exec('DELETE FROM integration_events WHERE provider = ? AND workspace_id = ? AND received_at < ?', provider, workspaceId, newer.installedAt);
  }

  /** Notes that this install must go with its machine; the next try is due in an hour. */
  scheduleRemoval(row: IntegrationIndexRow): void {
    this.sql.exec(
      'INSERT OR REPLACE INTO integration_removals (provider, workspace_id, environment_id, next_attempt_at) VALUES (?, ?, ?, ?)',
      row.provider, row.workspaceId, row.environmentId, this.deps.now() + INTEGRATION_REMOVAL_RETRY_MS,
    );
  }

  settleRemoval(provider: IntegrationProvider, workspaceId: string): void {
    this.sql.exec('DELETE FROM integration_removals WHERE provider = ? AND workspace_id = ?', provider, workspaceId);
  }

  /** Whether this install waits for its removal. */
  removing(provider: IntegrationProvider, workspaceId: string): boolean {
    return this.sql.exec('SELECT provider FROM integration_removals WHERE provider = ? AND workspace_id = ?', provider, workspaceId).toArray().length > 0;
  }

  /** The installs whose removal is due, each with the machine it was removed with. */
  dueRemovals(now: number): IntegrationIndexRow[] {
    const due = `SELECT provider, workspace_id, workspace_name, r.environment_id AS environment_id, installed_at
      FROM integration_removals r JOIN integration_installs i USING (provider, workspace_id)
      WHERE next_attempt_at <= ? ORDER BY next_attempt_at, provider, workspace_id`;
    return this.sql.exec<InstallSqlRow>(due, now).toArray().map(indexRowOf);
  }

  /**
   * Seals an event to the target machine and holds it; `full` past the D-6140-8 caps. The event id
   * is the envelope's own, so the frame, the row and the sealed envelope share one id.
   */
  intake(input: {
    eventId: string;
    provider: IntegrationProvider;
    workspaceId: string;
    environmentId: string;
    sessionId: string;
    kind: 'created' | 'prompted';
    plaintext: Uint8Array;
    publicKeyHex: string;
  }): { ok: true; event: PendingIntegrationEvent } | { ok: false; error: 'full' } {
    const sealed = sealTo(hexToBytes(input.publicKeyHex), input.plaintext);
    input.plaintext.fill(0);
    const totals = this.sql
      .exec<{ n: number; bytes: number | null }>('SELECT COUNT(*) AS n, SUM(size) AS bytes FROM integration_events')
      .toArray()[0];
    if ((totals?.n ?? 0) >= INTEGRATION_MAX_PENDING || (totals?.bytes ?? 0) + sealed.byteLength > INTEGRATION_MAX_SEALED_BYTES) {
      return { ok: false, error: 'full' };
    }
    const receivedAt = this.deps.now();
    this.sql.exec(
      `INSERT INTO integration_events (event_id, provider, workspace_id, environment_id, session_id, kind, received_at, size, next_attempt_at, sealed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      input.eventId, input.provider, input.workspaceId, input.environmentId, input.sessionId, input.kind, receivedAt, sealed.byteLength,
      // Durable Object SQLite binds a BLOB from an ArrayBuffer.
      sealed.buffer.slice(sealed.byteOffset, sealed.byteOffset + sealed.byteLength),
    );
    return {
      ok: true,
      event: {
        eventId: input.eventId, provider: input.provider, workspaceId: input.workspaceId, environmentId: input.environmentId,
        sessionId: input.sessionId, kind: input.kind, receivedAt, sealed,
      },
    };
  }

  /** Every held event for a machine, oldest first. */
  pendingFor(environmentId: string): PendingIntegrationEvent[] {
    return this.sql
      .exec<EventSqlRow>(`SELECT ${EVENT_COLUMNS} FROM integration_events WHERE environment_id = ? ORDER BY received_at, event_id`, environmentId)
      .toArray()
      .map(pendingOf);
  }

  /** Events whose nack delay has passed, oldest first. */
  dueRetries(now: number): PendingIntegrationEvent[] {
    return this.sql
      .exec<EventSqlRow>(
        `SELECT ${EVENT_COLUMNS} FROM integration_events WHERE next_attempt_at IS NOT NULL AND next_attempt_at <= ? ORDER BY received_at, event_id`,
        now,
      )
      .toArray()
      .map(pendingOf);
  }

  /** Marks events as sent and waiting for an answer. */
  markSent(eventIds: readonly string[]): void {
    for (const id of eventIds) this.sql.exec('UPDATE integration_events SET next_attempt_at = NULL WHERE event_id = ?', id);
  }

  ack(eventId: string, environmentId: string): void {
    this.sql.exec('DELETE FROM integration_events WHERE event_id = ? AND environment_id = ?', eventId, environmentId);
  }

  /** D-6140-8: re-send at `max(retryAfterSeconds, 60 s)`. */
  nack(eventId: string, environmentId: string, retryAfterSeconds: number): void {
    const at = this.deps.now() + Math.max(retryAfterSeconds, MIN_RETRY_SECONDS) * 1000;
    this.sql.exec('UPDATE integration_events SET next_attempt_at = ? WHERE event_id = ? AND environment_id = ?', at, eventId, environmentId);
  }

  /** Deletes every event held for `INTEGRATION_HOLD_MS` or longer and returns the expired `created` ones. */
  expire(now: number): ExpiredIntegrationEvent[] {
    const cutoff = now - INTEGRATION_HOLD_MS;
    const created = this.sql
      .exec<EventSqlRow>(`SELECT ${EVENT_COLUMNS} FROM integration_events WHERE received_at <= ? AND kind = 'created' ORDER BY received_at, event_id`, cutoff)
      .toArray()
      .map((r) => ({ provider: storedProviderOf(r.provider), workspaceId: r.workspace_id, environmentId: r.environment_id, sessionId: r.session_id }));
    this.sql.exec('DELETE FROM integration_events WHERE received_at <= ?', cutoff);
    return created;
  }

  /** When the alarm should next fire: the oldest expiry, the earliest due retry or the next try of a removal; null when nothing waits. */
  nextAlarm(): number | null {
    const row = this.sql
      .exec<{ oldest: number | null; retry: number | null }>('SELECT MIN(received_at) AS oldest, MIN(next_attempt_at) AS retry FROM integration_events')
      .toArray()[0];
    const removal = this.sql.exec<{ next: number | null }>('SELECT MIN(next_attempt_at) AS next FROM integration_removals').toArray()[0];
    const times = [row?.oldest == null ? null : row.oldest + INTEGRATION_HOLD_MS, row?.retry ?? null, removal?.next ?? null].filter((t): t is number => t !== null);
    return times.length === 0 ? null : Math.min(...times);
  }

  deleteForMachine(environmentId: string): void {
    this.sql.exec('DELETE FROM integration_events WHERE environment_id = ?', environmentId);
  }

  deleteForWorkspace(provider: IntegrationProvider, workspaceId: string): void {
    this.sql.exec('DELETE FROM integration_events WHERE provider = ? AND workspace_id = ?', provider, workspaceId);
  }

  /** Oldest install first. */
  installs(): IntegrationIndexRow[] {
    return this.sql
      .exec<InstallSqlRow>('SELECT * FROM integration_installs ORDER BY installed_at, provider, workspace_id')
      .toArray()
      .map(indexRowOf);
  }

  installsFor(environmentId: string): IntegrationIndexRow[] {
    return this.installs().filter((row) => row.environmentId === environmentId);
  }

  install(provider: IntegrationProvider, workspaceId: string): IntegrationIndexRow | null {
    return this.installs().find((row) => row.provider === provider && row.workspaceId === workspaceId) ?? null;
  }

  private stateRow(nonceHash: string, provider: IntegrationProvider): StateSqlRow | undefined {
    const row = this.sql.exec<StateSqlRow>('SELECT * FROM integration_states WHERE nonce_hash = ?', nonceHash).toArray()[0];
    return row !== undefined && storedProviderOf(row.provider) === provider ? row : undefined;
  }

  private ownerRow(nonceHash: string): OwnerSqlRow | undefined {
    return this.sql.exec<OwnerSqlRow>('SELECT * FROM integration_state_owners WHERE nonce_hash = ?', nonceHash).toArray()[0];
  }

  /** PAN-6957 D-6: no state → unknown; a missing, unverified or other browser's owner row → spend, not_owner. */
  private ownerCheck(nonceHash: string, browserHash: string, provider: IntegrationProvider): OwnerAnswer {
    if (!this.stateRow(nonceHash, provider)) return 'unknown';
    const owner = this.ownerRow(nonceHash);
    if (!owner || owner.verified !== 1 || !timingSafeEqualHex(owner.browser_hash, browserHash)) {
      this.deleteState(nonceHash);
      return 'not_owner';
    }
    return 'ok';
  }

  private deleteState(nonceHash: string): void {
    this.sql.exec('DELETE FROM integration_states WHERE nonce_hash = ?', nonceHash);
    this.sql.exec('DELETE FROM integration_state_owners WHERE nonce_hash = ?', nonceHash);
  }

  private purgeStates(): void {
    this.sql.exec('DELETE FROM integration_states WHERE expires_at <= ?', this.deps.now());
    this.sql.exec('DELETE FROM integration_state_owners WHERE nonce_hash NOT IN (SELECT nonce_hash FROM integration_states)');
  }
}

/**
 * PAN-6506 D-2: stored rows read as their own provider. Only Linear wrote rows before the provider
 * column was read, so an unknown value is a legacy Linear row (no table rewrite).
 */
function storedProviderOf(value: string): IntegrationProvider {
  return (DELEGATION_PROVIDERS as readonly string[]).includes(value) ? (value as IntegrationProvider) : 'linear';
}

function pendingOf(r: EventSqlRow): PendingIntegrationEvent {
  return {
    eventId: r.event_id,
    provider: storedProviderOf(r.provider),
    workspaceId: r.workspace_id,
    environmentId: r.environment_id,
    sessionId: r.session_id,
    kind: r.kind === 'prompted' ? 'prompted' : 'created',
    receivedAt: r.received_at,
    sealed: ArrayBuffer.isView(r.sealed) ? new Uint8Array(r.sealed.buffer, r.sealed.byteOffset, r.sealed.byteLength) : new Uint8Array(r.sealed),
  };
}

/** The frame that carries one held event to its machine. */
export function integrationEventFrame(event: PendingIntegrationEvent): DirectoryToMachineFrame {
  return {
    type: 'integration-event',
    eventId: event.eventId,
    provider: event.provider,
    workspaceId: event.workspaceId,
    receivedAt: event.receivedAt,
    sealed: bytesToBase64(event.sealed),
  };
}

function indexRowOf(row: InstallSqlRow): IntegrationIndexRow {
  return {
    provider: storedProviderOf(row.provider),
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name,
    environmentId: row.environment_id,
    installedAt: row.installed_at,
  };
}

/** What the account DO lends this module for one request or internal call. */
export interface IntegrationHost {
  readonly env: Env;
  readonly store: IntegrationAccountStore;
  /** The account DO's id, hex (`ctx.id.toString()`). */
  readonly accountDoId: string;
  /** Sends `integration-changed` to every machine socket of the account. */
  broadcastChanged(): void;
  /** A machine in the directory, or null. */
  machine(environmentId: string): { readonly label: string; readonly publicKeyHex: string } | null;
  /** Sends to every open socket of a machine; true when at least one socket got it. */
  sendToMachine(environmentId: string, frame: DirectoryToMachineFrame): boolean;
  /** Re-arms the DO alarm for the inbox and the held integration events. */
  rearm(): Promise<void>;
}

export interface IntegrationRequestContext extends IntegrationHost {
  /** The requesting machine. */
  readonly environmentId: string;
  /** Its X25519 public key, hex; null when the machine is not in the directory. */
  readonly publicKeyHex: string | null;
  send(frame: DirectoryToMachineFrame): void;
}

/** The error codes an integration request answers, with their operator-facing messages. */
const MESSAGES = {
  integration_not_configured: 'Integrations are not configured on this directory',
  unknown_install: 'This account has no install in that workspace',
  not_target_machine: 'Only the machine the install was made from can use it',
  reconnect_required: 'The provider refused the stored token; install Overdeck again to reconnect',
  upstream_unavailable: 'The integration service did not answer; try again',
  allowlist_full: 'The allowlist holds at most 200 people besides the installer',
  unknown_machine: 'This machine is not in the directory',
  bad_frame: 'This provider does not support that request',
} as const satisfies { readonly [K in ConnectErrorCode]?: string };

type IntegrationErrorCode = keyof typeof MESSAGES;

class IntegrationRequestError extends Error {
  constructor(readonly code: IntegrationErrorCode) {
    super(code);
  }
}

/** Answers one machine request frame to its socket: the answer frame, or `error` with the requestId. */
export async function handleIntegrationRequest(frame: IntegrationRequestFrame, ctx: IntegrationRequestContext): Promise<void> {
  try {
    ctx.send(await answer(frame, ctx));
    logFrame(frame.type, ctx.environmentId, 'answered');
  } catch (err) {
    const code: IntegrationErrorCode = err instanceof IntegrationRequestError ? err.code : 'upstream_unavailable';
    ctx.send({ type: 'error', code, message: MESSAGES[code], requestId: frame.requestId });
    logFrame(frame.type, ctx.environmentId, code);
  }
}

async function answer(frame: IntegrationRequestFrame, ctx: IntegrationRequestContext): Promise<DirectoryToMachineFrame> {
  // PAN-7717: no other provider has these calls, configured or not.
  if (frame.type === 'integration-chat' && frame.provider !== 'google-chat') throw new IntegrationRequestError('bad_frame');
  // PAN-6141: a frame naming a provider needs that provider's secrets; a list needs at least one.
  // PAN-6924 D-6: disconnecting Jira never depends on Atlassian's secrets.
  const configured = 'provider' in frame
    ? providerConfigured(ctx.env, frame.provider) || (frame.provider === 'jira' && frame.type === 'integration-uninstall')
    : SERVED_INTEGRATION_PROVIDERS.some((provider) => providerConfigured(ctx.env, provider));
  if (!configured) throw new IntegrationRequestError('integration_not_configured');
  switch (frame.type) {
    case 'integration-install-start': {
      if (frame.provider === 'jira' && !jiraInstallsOpen(ctx.env)) throw new IntegrationRequestError('integration_not_configured');
      // PAN-6957 D-12: every install link passes the owner check on account.overdeck.ai; without it none can finish.
      if (parseOwnerCheckConfig(ctx.env) === null) throw new IntegrationRequestError('integration_not_configured');
      const config = parseConfig(ctx.env);
      if (!config.ok) throw new IntegrationRequestError('integration_not_configured');
      const { nonce, expiresAt } = await ctx.store.createState(frame.provider, ctx.environmentId);
      const url = `${config.config.publicBaseUrl}/i/${frame.provider}/install?state=${ctx.accountDoId}.${nonce}`;
      return { type: 'integration-install-url', requestId: frame.requestId, url, expiresAt };
    }
    case 'integration-list':
      return { type: 'integration-installs', requestId: frame.requestId, installs: await listInstalls(ctx) };
    case 'integration-allowlist': {
      if (frame.provider === 'jira') throw new IntegrationRequestError('bad_frame');
      indexed(ctx, frame.provider, frame.workspaceId);
      await callInstallAs(ctx, frame.provider, frame.workspaceId, INSTALL_PATHS.allowlist, { add: frame.add, remove: frame.remove });
      return { type: 'integration-installs', requestId: frame.requestId, installs: await listInstalls(ctx) };
    }
    case 'integration-token': {
      if (frame.provider === 'google-chat') throw new IntegrationRequestError('bad_frame');
      const row = indexed(ctx, frame.provider, frame.workspaceId);
      if (row.environmentId !== ctx.environmentId) throw new IntegrationRequestError('not_target_machine');
      if (ctx.publicKeyHex === null) throw new IntegrationRequestError('unknown_machine');
      const token = await callInstallAs(ctx, frame.provider, frame.workspaceId, INSTALL_PATHS.token, { environmentId: ctx.environmentId, forceRefresh: frame.forceRefresh });
      const payload: IntegrationTokenPayload = {
        accessToken: String(token['accessToken']),
        expiresAt: Number(token['expiresAt']),
        appUserId: String(token['appUserId']),
      };
      // D-6140-11: the token never crosses the socket in the clear.
      const sealed = sealTo(hexToBytes(ctx.publicKeyHex), new TextEncoder().encode(JSON.stringify(payload)));
      return { type: 'integration-token-result', requestId: frame.requestId, sealed: bytesToBase64(sealed) };
    }
    case 'integration-chat': {
      const row = indexed(ctx, frame.provider, frame.workspaceId);
      if (row.environmentId !== ctx.environmentId) throw new IntegrationRequestError('not_target_machine');
      const result = await callInstallAs(ctx, frame.provider, frame.workspaceId, INSTALL_PATHS.chat, { environmentId: ctx.environmentId, call: frame.call });
      return { type: 'integration-chat-result', requestId: frame.requestId, ...(result as unknown as IntegrationChatResult) };
    }
    case 'integration-uninstall': {
      const row = indexed(ctx, frame.provider, frame.workspaceId);
      // PAN-6924 D-16: a Jira grant is one person's access on one machine, so only that machine removes it.
      if (frame.provider === 'jira' && row.environmentId !== ctx.environmentId) throw new IntegrationRequestError('not_target_machine');
      const removed = await callInstallAs(ctx, frame.provider, frame.workspaceId, INSTALL_PATHS.uninstall, { environmentId: null, revoke: true });
      ctx.store.removeInstall(frame.provider, frame.workspaceId, removedUpTo(removed));
      ctx.broadcastChanged();
      return { type: 'integration-installs', requestId: frame.requestId, installs: await listInstalls(ctx) };
    }
  }
}

/** The index row this account owns for a workspace; `unknown_install` otherwise. */
function indexed(ctx: IntegrationHost, provider: IntegrationProvider, workspaceId: string): IntegrationIndexRow {
  const row = ctx.store.install(provider, workspaceId);
  if (row === null) throw new IntegrationRequestError('unknown_install');
  return row;
}

/**
 * Every install's view from its install DO; an install DO that disowns this account drops its index
 * row. An install DO whose provider is not configured is left out and keeps its index row, so one
 * provider's missing secrets never fail the whole list (PAN-6141). The same holds for an install that
 * waits for its removal and whose object fails (PAN-7695).
 */
async function listInstalls(ctx: IntegrationHost): Promise<IntegrationInstallView[]> {
  const views: IntegrationInstallView[] = [];
  for (const row of ctx.store.installs()) {
    try {
      views.push((await callInstallAs(ctx, row.provider, row.workspaceId, INSTALL_PATHS.status, {})) as unknown as IntegrationInstallView);
    } catch (err) {
      const code = err instanceof IntegrationRequestError ? err.code : null;
      // A connect can have come between: only the entry that was read goes.
      if (code === 'unknown_install') ctx.store.removeInstall(row.provider, row.workspaceId, row.installedAt);
      else if (code !== 'integration_not_configured' && !ctx.store.removing(row.provider, row.workspaceId)) throw err;
    }
  }
  return views;
}

/** The `upTo` of `removeInstall` from an uninstall's answer, which says when the connection it removed was made. */
function removedUpTo(answer: Record<string, unknown>): number | undefined {
  return typeof answer['installedAt'] === 'number' ? answer['installedAt'] : undefined;
}

/**
 * POSTs to a workspace's install DO as this account; a non-200 answer becomes its error code. The
 * install DO is named `<provider>:<workspaceId>` (PAN-6506), and `HDR_PROVIDER` picks its host (PAN-6141).
 */
async function callInstallAs(
  ctx: IntegrationHost,
  provider: IntegrationProvider,
  workspaceId: string,
  path: string,
  body: unknown,
): Promise<Record<string, unknown>> {
  const stub = ctx.env.INSTALLS.get(ctx.env.INSTALLS.idFromName(`${provider}:${workspaceId}`));
  const res = await stub.fetch('https://install' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [HDR_ACCOUNT_DO]: ctx.accountDoId, [HDR_PROVIDER]: provider },
    body: JSON.stringify(body),
  });
  let answer: Record<string, unknown> = {};
  try {
    const value: unknown = await res.json();
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) answer = value as Record<string, unknown>;
  } catch {
    // Not JSON: mapped by status below.
  }
  if (res.status === 200) return answer;
  throw new IntegrationRequestError(errorCodeOf(res.status, answer['error']));
}

function errorCodeOf(status: number, error: unknown): IntegrationErrorCode {
  if (typeof error === 'string' && error in MESSAGES) return error as IntegrationErrorCode;
  if (status === 404) return 'unknown_install';
  if (status === 403) return 'not_target_machine';
  if (status === 409) return 'reconnect_required';
  if (status === 503) return 'integration_not_configured';
  return 'upstream_unavailable';
}

/** The internal account DO paths of section 8. */
export const INTEGRATION_INTERNAL_PATHS: readonly string[] = [
  INTERNAL.integrationState,
  INTERNAL.integrationInstalled,
  INTERNAL.integrationRemoved,
  INTERNAL.integrationNotify,
  INTERNAL.integrationEvent,
];

const NONCE_HASH_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^[0-9A-Za-z_-]{1,64}$/;
// eslint-disable-next-line no-control-regex -- names must not carry control characters
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

class BadInternal extends Error {}

/** `/integration-state`, `/integration-installed`, `/integration-removed`, `/integration-notify`, `/integration-event`. */
export async function handleIntegrationInternal(pathname: string, req: Request, ctx: IntegrationHost): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    const value: unknown = await req.json();
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return json({ error: 'bad_request' }, 400);
    body = value as Record<string, unknown>;
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  try {
    switch (pathname) {
      case INTERNAL.integrationState:
        return await stateOp(body, ctx);
      case INTERNAL.integrationInstalled: {
        const row: IntegrationIndexRow = {
          provider: providerOf(body['provider']),
          workspaceId: idOf(body['workspaceId']),
          workspaceName: nameOf(body['workspaceName']),
          environmentId: idOf(body['environmentId']),
          installedAt: timeOf(body['installedAt']),
        };
        // PAN-6924 D-7: a machine removed during the sign-in gets no grant; the install DO undoes its side.
        if (row.provider === 'jira' && ctx.machine(row.environmentId) === null) {
          logFrame('integration-installed', row.environmentId, 'unknown_machine');
          return json({ error: 'unknown_machine' }, 404);
        }
        ctx.store.upsertInstall(row);
        ctx.broadcastChanged();
        logFrame('integration-installed', null, 'ok');
        return json({ ok: true });
      }
      case INTERNAL.integrationRemoved:
        ctx.store.removeInstall(providerOf(body['provider']), idOf(body['workspaceId']));
        ctx.broadcastChanged();
        logFrame('integration-removed', null, 'ok');
        return json({ ok: true });
      case INTERNAL.integrationNotify:
        ctx.broadcastChanged();
        return json({ ok: true });
      case INTERNAL.integrationEvent:
        return await integrationEvent(body, ctx);
      default:
        return json({ error: 'not_found' }, 404);
    }
  } catch (err) {
    if (err instanceof BadInternal) return json({ error: 'bad_request' }, 400);
    throw err;
  }
}

/**
 * `/integration-event` from the install DO: seal to the target machine, send it live when the machine
 * is online, otherwise hold it. 404 when the machine left the directory, 429 past the caps.
 */
async function integrationEvent(body: Record<string, unknown>, ctx: IntegrationHost): Promise<Response> {
  const provider = providerOf(body['provider']);
  // PAN-6924: Jira triggers never pass through the Worker.
  if (provider === 'jira') throw new BadInternal();
  const workspaceId = idOf(body['workspaceId']);
  const environmentId = idOf(body['environmentId']);
  const sessionId = idOf(body['sessionId']);
  const kind = body['kind'];
  if (kind !== 'created' && kind !== 'prompted') throw new BadInternal();
  const plaintext = base64Of(body['plaintextB64']);
  const machine = ctx.machine(environmentId);
  if (machine === null) {
    logFrame('integration-event', environmentId, 'unknown_machine');
    return json({ error: 'unknown_machine' }, 404);
  }
  const result = ctx.store.intake({ eventId: envelopeEventId(plaintext), provider, workspaceId, environmentId, sessionId, kind, plaintext, publicKeyHex: machine.publicKeyHex });
  if (!result.ok) {
    logFrame('integration-event', environmentId, 'full');
    return json({ error: 'full', label: machine.label }, 429);
  }
  const delivered = ctx.sendToMachine(environmentId, integrationEventFrame(result.event));
  if (delivered) ctx.store.markSent([result.event.eventId]);
  await ctx.rearm();
  logFrame('integration-event', environmentId, delivered ? 'delivered' : 'held');
  return json({ delivered, label: machine.label });
}

/** Sends a machine every event held for it (after its `welcome`). */
export function deliverIntegrationEvents(ctx: IntegrationHost, environmentId: string): void {
  const pending = ctx.store.pendingFor(environmentId);
  for (const event of pending) ctx.sendToMachine(environmentId, integrationEventFrame(event));
  ctx.store.markSent(pending.map((e) => e.eventId));
}

/**
 * The alarm's integration half: expire held events (posting D-6140-9's error for each expired
 * `created` event through its install DO), re-send due nacks and try the due removals again. Due
 * events for an offline machine wait for its welcome.
 */
export async function integrationAlarm(ctx: IntegrationHost, now: number): Promise<void> {
  for (const expired of ctx.store.expire(now)) {
    const machine = ctx.machine(expired.environmentId);
    if (machine === null) continue;
    try {
      await callInstallAs(ctx, expired.provider, expired.workspaceId, INSTALL_PATHS.expired, { sessionId: expired.sessionId, label: machine.label });
      logFrame('integration-expired', expired.environmentId, 'reported');
    } catch {
      logFrame('integration-expired', expired.environmentId, 'report_failed');
    }
  }
  const due = ctx.store.dueRetries(now);
  for (const event of due) ctx.sendToMachine(event.environmentId, integrationEventFrame(event));
  ctx.store.markSent(due.map((e) => e.eventId));
  await removeInstalls(ctx, ctx.store.dueRemovals(now));
}

/** D-6140-14: a removed machine loses its held events and every install that targets it. */
export async function forgetIntegrationMachine(ctx: IntegrationHost, environmentId: string): Promise<void> {
  ctx.store.deleteForMachine(environmentId);
  await removeInstalls(ctx, ctx.store.installsFor(environmentId));
}

/**
 * Uninstalls each install as part of the removal of its machine (PAN-7695). Every one is noted, with
 * the alarm set, before the first is tried, so neither a failure nor a restart loses one.
 */
async function removeInstalls(ctx: IntegrationHost, installs: readonly IntegrationIndexRow[]): Promise<void> {
  if (installs.length === 0) return;
  for (const row of installs) ctx.store.scheduleRemoval(row);
  await ctx.rearm();
  for (const row of installs) {
    // Installed again while this waited for another object: that install stays.
    if (!ctx.store.removing(row.provider, row.workspaceId)) continue;
    if (!(await uninstallAs(ctx, row, row.environmentId))) logFrame('integration-forget', row.environmentId, 'uninstall_failed');
  }
  ctx.broadcastChanged();
}

/** `/delete-account` (FR-12): tries every install of the account; one that fails keeps its index row for the next call. */
export async function uninstallAllIntegrations(ctx: IntegrationHost): Promise<void> {
  for (const row of ctx.store.installs()) {
    if (!(await uninstallAs(ctx, row, null))) logFrame('integration-delete-account', row.environmentId, 'uninstall_failed');
  }
}

/**
 * Uninstalls `row` with revoke, and drops its index row once the record is gone: deleted now, or
 * unknown to its object (PAN-7695 D-6). `environmentId` is the removed machine, or null for the whole
 * account. False means that the record can still be there; its index row then stays.
 */
async function uninstallAs(ctx: IntegrationHost, row: IntegrationIndexRow, environmentId: string | null): Promise<boolean> {
  let upTo: number | undefined = row.installedAt;
  try {
    const answer = await callInstallAs(ctx, row.provider, row.workspaceId, INSTALL_PATHS.uninstall, { environmentId, revoke: true });
    if (answer['removed'] === false) {
      // Another machine's record now, so it and its entry stay (PAN-7794). A newer entry has ended the wait itself.
      if (ctx.store.install(row.provider, row.workspaceId)?.installedAt === row.installedAt) ctx.store.settleRemoval(row.provider, row.workspaceId);
      return true;
    }
    upTo = removedUpTo(answer);
  } catch (err) {
    if (!(err instanceof IntegrationRequestError) || err.code !== 'unknown_install') return false;
  }
  ctx.store.removeInstall(row.provider, row.workspaceId, upTo);
  return true;
}

/** The envelope's `eventId` (our own JSON from install.ts); a UUID or the body is refused. */
function envelopeEventId(plaintext: Uint8Array): string {
  let envelope: unknown;
  try {
    envelope = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    throw new BadInternal();
  }
  const eventId = typeof envelope === 'object' && envelope !== null ? (envelope as Record<string, unknown>)['eventId'] : undefined;
  if (typeof eventId !== 'string' || !EVENT_ID_RE.test(eventId)) throw new BadInternal();
  return eventId;
}

function base64Of(value: unknown): Uint8Array {
  if (typeof value !== 'string' || value === '' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new BadInternal();
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function stateOp(body: Record<string, unknown>, ctx: IntegrationHost): Promise<Response> {
  const unknown = (): Response => json({ error: 'unknown_state' }, 404);
  // PAN-6957 D-6: the state was spent because the browser is not the one that passed the owner check.
  const answer = (result: OwnerAnswer): Response => (result === 'ok' ? json({ ok: true }) : result === 'not_owner' ? json({ error: 'not_owner' }, 403) : unknown());
  switch (body['op']) {
    case 'create': {
      const provider = providerOf(body['provider']);
      // No state for a provider whose secrets are not set: nothing could complete it.
      if (!providerConfigured(ctx.env, provider)) throw new BadInternal();
      const { nonce, expiresAt } = await ctx.store.createState(provider, idOf(body['environmentId']));
      return json({ state: `${ctx.accountDoId}.${nonce}`, expiresAt });
    }
    case 'peek': {
      const stage = body['stage'];
      if (stage !== 'new' && stage !== 'identified') throw new BadInternal();
      return answer(ctx.store.peekState(nonceHashOf(body['nonceHash']), nonceHashOf(body['browserHash']), stage, stateProviderOf(body['provider'])));
    }
    case 'owner-begin': {
      const begun = ctx.store.beginOwner(nonceHashOf(body['nonceHash']), nonceHashOf(body['browserHash']), stateProviderOf(body['provider']));
      return begun ? json({ ok: true }) : unknown();
    }
    case 'owner-verify':
      return answer(ctx.store.verifyOwner(nonceHashOf(body['nonceHash']), nonceHashOf(body['browserHash']), stateProviderOf(body['provider'])));
    case 'spend':
      return ctx.store.spendState(nonceHashOf(body['nonceHash']), stateProviderOf(body['provider'])) ? json({ ok: true }) : unknown();
    case 'identify': {
      const installer = body['installer'];
      if (typeof installer !== 'object' || installer === null) throw new BadInternal();
      const user = installer as Record<string, unknown>;
      const identified = ctx.store.identifyState(
        nonceHashOf(body['nonceHash']),
        nonceHashOf(body['browserHash']),
        { id: idOf(user['id']), name: nameOf(user['name']) },
        idOf(body['workspaceId']),
        nameOf(body['workspaceName']),
        stateProviderOf(body['provider']),
      );
      return answer(identified);
    }
    case 'consume': {
      const consumed = ctx.store.consumeState(nonceHashOf(body['nonceHash']), nonceHashOf(body['browserHash']), stateProviderOf(body['provider']));
      if (consumed === 'not_owner') return answer('not_owner');
      return consumed === null ? unknown() : json({ ok: true, ...consumed });
    }
    default:
      throw new BadInternal();
  }
}

/** A provider this Worker serves (PAN-6141); GitHub delegation runs on the machine and never reaches it. */
function providerOf(value: unknown): IntegrationProvider {
  if (typeof value !== 'string' || !(SERVED_INTEGRATION_PROVIDERS as readonly string[]).includes(value)) throw new BadInternal();
  return value as IntegrationProvider;
}

/** A state op's provider: absent means Linear, whose routes send none (PAN-6141). */
function stateProviderOf(value: unknown): IntegrationProvider {
  return value === undefined ? 'linear' : providerOf(value);
}

function idOf(value: unknown): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new BadInternal();
  return value;
}

function nameOf(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128 || CONTROL_RE.test(value)) throw new BadInternal();
  return value;
}

function nonceHashOf(value: unknown): string {
  if (typeof value !== 'string' || !NONCE_HASH_RE.test(value)) throw new BadInternal();
  return value;
}

function timeOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new BadInternal();
  return value;
}
