/**
 * The account Durable Object's side of the integration intake (PRD PAN-6140 WI-7, section 7.1,
 * D-6140-2). Web APIs only; directory.ts only dispatches here.
 *
 * Three tables: `integration_installs` (which provider workspaces this account owns, for listing and
 * teardown), `integration_states` (pending OAuth installs, single use, 15 minutes) and
 * `integration_events` (held sealed events; WI-8 fills it). The install record, tokens and allowlist
 * live only in each workspace's IntegrationInstall DO (install.ts), so nothing is stored twice.
 *
 * Machines reach this through the `integration-*` request frames (`handleIntegrationRequest`); the
 * OAuth routes and the install DOs reach it through the internal paths (`handleIntegrationInternal`).
 * There is no plan check on any of it (D-6140-18).
 */
import type {
  ConnectErrorCode,
  DirectoryToMachineFrame,
  IntegrationInstallView,
  IntegrationProvider,
  IntegrationTokenPayload,
  IntegrationUser,
} from '../../../../packages/contracts/src/connect.ts';
import type { IntegrationRequestFrame } from '../directory-state.ts';
import type { Deps, Env } from '../env.ts';
import { HDR_ACCOUNT_DO, INSTALL_PATHS, INTERNAL, parseConfig, parseLinearConfig } from '../env.ts';
import { bytesToHex, hexToBytes } from '../fingerprint.ts';
import { json } from '../http.ts';
import type { InboxSql } from '../inbox.ts';
import { bytesToBase64, sha256Hex } from '../inbox.ts';
import { logFrame } from '../log.ts';
import { sealTo } from '../seal.ts';

/** How long an install link stays usable (FR-3). */
export const INTEGRATION_STATE_TTL_MS = 900_000;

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
  `CREATE TABLE IF NOT EXISTS integration_events (
    event_id TEXT PRIMARY KEY, provider TEXT NOT NULL, workspace_id TEXT NOT NULL,
    environment_id TEXT NOT NULL, session_id TEXT NOT NULL, kind TEXT NOT NULL,
    received_at INTEGER NOT NULL, size INTEGER NOT NULL, next_attempt_at INTEGER,
    sealed BLOB NOT NULL)`,
];

export type IntegrationStateStage = 'new' | 'identified';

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

  peekState(nonceHash: string, stage: IntegrationStateStage): boolean {
    this.purgeStates();
    return this.stateRow(nonceHash)?.stage === stage;
  }

  /** Records the identified installer and workspace; only a `new` state can be identified. */
  identifyState(nonceHash: string, installer: IntegrationUser, workspaceId: string, workspaceName: string): boolean {
    this.purgeStates();
    if (this.stateRow(nonceHash)?.stage !== 'new') return false;
    this.sql.exec(
      `UPDATE integration_states SET stage = 'identified', installer_id = ?, installer_name = ?, workspace_id = ?, workspace_name = ? WHERE nonce_hash = ?`,
      installer.id, installer.name, workspaceId, workspaceName, nonceHash,
    );
    return true;
  }

  /** Deletes the state and returns it; null when it is unknown or expired. Works once. */
  consumeState(nonceHash: string): ConsumedState | null {
    this.purgeStates();
    const row = this.stateRow(nonceHash);
    if (!row) return null;
    this.sql.exec('DELETE FROM integration_states WHERE nonce_hash = ?', nonceHash);
    return {
      environmentId: row.environment_id,
      installer: row.installer_id !== null && row.installer_name !== null ? { id: row.installer_id, name: row.installer_name } : null,
      workspaceId: row.workspace_id,
      workspaceName: row.workspace_name,
    };
  }

  upsertInstall(row: IntegrationIndexRow): void {
    this.sql.exec(
      `INSERT INTO integration_installs (provider, workspace_id, workspace_name, environment_id, installed_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(provider, workspace_id) DO UPDATE SET workspace_name = excluded.workspace_name,
         environment_id = excluded.environment_id, installed_at = excluded.installed_at`,
      row.provider, row.workspaceId, row.workspaceName, row.environmentId, row.installedAt,
    );
  }

  /** Deletes the index row and that workspace's held events. */
  removeInstall(provider: IntegrationProvider, workspaceId: string): void {
    this.sql.exec('DELETE FROM integration_installs WHERE provider = ? AND workspace_id = ?', provider, workspaceId);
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

  private stateRow(nonceHash: string): StateSqlRow | undefined {
    return this.sql.exec<StateSqlRow>('SELECT * FROM integration_states WHERE nonce_hash = ?', nonceHash).toArray()[0];
  }

  private purgeStates(): void {
    this.sql.exec('DELETE FROM integration_states WHERE expires_at <= ?', this.deps.now());
  }
}

function indexRowOf(row: InstallSqlRow): IntegrationIndexRow {
  return {
    provider: 'linear',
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
  not_target_machine: 'Only the machine the install was made from can use its token',
  reconnect_required: 'Linear refused the stored token; install Overdeck again to reconnect',
  upstream_unavailable: 'The integration service did not answer; try again',
  allowlist_full: 'The allowlist holds at most 200 people besides the installer',
  unknown_machine: 'This machine is not in the directory',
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
  if (parseLinearConfig(ctx.env) === null) throw new IntegrationRequestError('integration_not_configured');
  switch (frame.type) {
    case 'integration-install-start': {
      const config = parseConfig(ctx.env);
      if (!config.ok) throw new IntegrationRequestError('integration_not_configured');
      const { nonce, expiresAt } = await ctx.store.createState(frame.provider, ctx.environmentId);
      const url = `${config.config.publicBaseUrl}/i/${frame.provider}/install?state=${ctx.accountDoId}.${nonce}`;
      return { type: 'integration-install-url', requestId: frame.requestId, url, expiresAt };
    }
    case 'integration-list':
      return { type: 'integration-installs', requestId: frame.requestId, installs: await listInstalls(ctx) };
    case 'integration-allowlist': {
      indexed(ctx, frame.provider, frame.workspaceId);
      await callInstall(ctx, frame.workspaceId, INSTALL_PATHS.allowlist, { add: frame.add, remove: frame.remove });
      return { type: 'integration-installs', requestId: frame.requestId, installs: await listInstalls(ctx) };
    }
    case 'integration-token': {
      const row = indexed(ctx, frame.provider, frame.workspaceId);
      if (row.environmentId !== ctx.environmentId) throw new IntegrationRequestError('not_target_machine');
      if (ctx.publicKeyHex === null) throw new IntegrationRequestError('unknown_machine');
      const token = await callInstall(ctx, frame.workspaceId, INSTALL_PATHS.token, { environmentId: ctx.environmentId, forceRefresh: frame.forceRefresh });
      const payload: IntegrationTokenPayload = {
        accessToken: String(token['accessToken']),
        expiresAt: Number(token['expiresAt']),
        appUserId: String(token['appUserId']),
      };
      // D-6140-11: the token never crosses the socket in the clear.
      const sealed = sealTo(hexToBytes(ctx.publicKeyHex), new TextEncoder().encode(JSON.stringify(payload)));
      return { type: 'integration-token-result', requestId: frame.requestId, sealed: bytesToBase64(sealed) };
    }
    case 'integration-uninstall': {
      indexed(ctx, frame.provider, frame.workspaceId);
      await callInstall(ctx, frame.workspaceId, INSTALL_PATHS.uninstall, { environmentId: null, revoke: true });
      ctx.store.removeInstall(frame.provider, frame.workspaceId);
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

/** Every install's view from its install DO; an install DO that disowns this account drops its index row. */
async function listInstalls(ctx: IntegrationHost): Promise<IntegrationInstallView[]> {
  const views: IntegrationInstallView[] = [];
  for (const row of ctx.store.installs()) {
    try {
      views.push((await callInstall(ctx, row.workspaceId, INSTALL_PATHS.status, {})) as unknown as IntegrationInstallView);
    } catch (err) {
      if (!(err instanceof IntegrationRequestError) || err.code !== 'unknown_install') throw err;
      ctx.store.removeInstall(row.provider, row.workspaceId);
    }
  }
  return views;
}

/** POSTs to a workspace's install DO as this account; a non-200 answer becomes its error code. */
async function callInstall(ctx: IntegrationHost, workspaceId: string, path: string, body: unknown): Promise<Record<string, unknown>> {
  const stub = ctx.env.INSTALLS.get(ctx.env.INSTALLS.idFromName(`linear:${workspaceId}`));
  const res = await stub.fetch('https://install' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [HDR_ACCOUNT_DO]: ctx.accountDoId },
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

/** The internal account DO paths of section 8 this item serves. */
export const INTEGRATION_INTERNAL_PATHS: readonly string[] = [
  INTERNAL.integrationState,
  INTERNAL.integrationInstalled,
  INTERNAL.integrationRemoved,
  INTERNAL.integrationNotify,
];

const NONCE_HASH_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^[0-9A-Za-z_-]{1,64}$/;
// eslint-disable-next-line no-control-regex -- names must not carry control characters
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

class BadInternal extends Error {}

/** `/integration-state`, `/integration-installed`, `/integration-removed`, `/integration-notify`. */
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
        ctx.store.upsertInstall({
          provider: providerOf(body['provider']),
          workspaceId: idOf(body['workspaceId']),
          workspaceName: nameOf(body['workspaceName']),
          environmentId: idOf(body['environmentId']),
          installedAt: timeOf(body['installedAt']),
        });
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
      default:
        return json({ error: 'not_found' }, 404);
    }
  } catch (err) {
    if (err instanceof BadInternal) return json({ error: 'bad_request' }, 400);
    throw err;
  }
}

async function stateOp(body: Record<string, unknown>, ctx: IntegrationHost): Promise<Response> {
  const unknown = (): Response => json({ error: 'unknown_state' }, 404);
  switch (body['op']) {
    case 'create': {
      const { nonce, expiresAt } = await ctx.store.createState(providerOf(body['provider']), idOf(body['environmentId']));
      return json({ state: `${ctx.accountDoId}.${nonce}`, expiresAt });
    }
    case 'peek': {
      const stage = body['stage'];
      if (stage !== 'new' && stage !== 'identified') throw new BadInternal();
      return ctx.store.peekState(nonceHashOf(body['nonceHash']), stage) ? json({ ok: true }) : unknown();
    }
    case 'identify': {
      const installer = body['installer'];
      if (typeof installer !== 'object' || installer === null) throw new BadInternal();
      const user = installer as Record<string, unknown>;
      const ok = ctx.store.identifyState(
        nonceHashOf(body['nonceHash']),
        { id: idOf(user['id']), name: nameOf(user['name']) },
        idOf(body['workspaceId']),
        nameOf(body['workspaceName']),
      );
      return ok ? json({ ok: true }) : unknown();
    }
    case 'consume': {
      const consumed = ctx.store.consumeState(nonceHashOf(body['nonceHash']));
      return consumed === null ? unknown() : json({ ok: true, ...consumed });
    }
    default:
      throw new BadInternal();
  }
}

function providerOf(value: unknown): IntegrationProvider {
  if (value !== 'linear') throw new BadInternal();
  return value;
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
