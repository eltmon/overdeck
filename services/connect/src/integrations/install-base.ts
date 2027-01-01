/**
 * The provider-neutral half of the IntegrationInstall Durable Object (PRD PAN-6141 WI-3). Web APIs
 * only. `IntegrationInstallHost` (install.ts) and `SlackInstallHost` (slack-install.ts) extend it.
 *
 * It owns the install schema, the record, ownership checks, the allowlist and its view, the dedupe
 * table (its ids are deleted by the object's alarm, install-expiry.ts), the queue of installs and uninstalls, the
 * deletion of a connection that nobody signed in to again (`endUnrenewed`, PAN-7697) and the calls back to the owning
 * account Durable Object.
 * Everything that talks to a provider stays in the subclass, so this file names no provider.
 *
 * `adopt` stores an install after the account has its index row, because that row is the only way to
 * the record: a record without a row could never be listed or removed (PAN-7695). A row without a
 * record is harmless: the account drops it when it next lists its installs.
 */
import type { IntegrationInstallView, IntegrationProvider, IntegrationUser } from '../../../../packages/contracts/src/connect.ts';
import { INTEGRATION_ALLOWLIST_MAX, INTEGRATION_HOLD_MS } from '../../../../packages/contracts/src/connect.ts';
import type { Deps, Env } from '../env.ts';
import { INTERNAL } from '../env.ts';
import { json } from '../http.ts';
import { logFrame } from '../log.ts';
import { deletionTime, expireRows } from './install-expiry.ts';

export const INSTALL_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS install (
    id INTEGER PRIMARY KEY CHECK (id = 1), provider TEXT NOT NULL, workspace_id TEXT NOT NULL,
    workspace_name TEXT NOT NULL, account_do_id TEXT NOT NULL, environment_id TEXT NOT NULL,
    app_user_id TEXT NOT NULL, installer_id TEXT NOT NULL, installer_name TEXT NOT NULL,
    status TEXT NOT NULL,
    access_ct TEXT, access_expires_at INTEGER, refresh_ct TEXT,
    installed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  'CREATE TABLE IF NOT EXISTS allowlist (user_id TEXT PRIMARY KEY, name TEXT NOT NULL, added_at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS seen_deliveries (key TEXT PRIMARY KEY, at INTEGER NOT NULL)',
];

export const ID_RE = /^[0-9A-Za-z_-]{1,64}$/;
export const ACCOUNT_DO_ID_RE = /^[0-9a-f]{64}$/;
// eslint-disable-next-line no-control-regex -- names must not carry control characters
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export interface InstallRow extends Record<string, SqlStorageValue> {
  provider: string;
  workspace_id: string;
  workspace_name: string;
  account_do_id: string;
  environment_id: string;
  app_user_id: string;
  installer_id: string;
  installer_name: string;
  status: string;
  access_ct: string | null;
  access_expires_at: number | null;
  refresh_ct: string | null;
  installed_at: number;
  updated_at: number;
}

export type TokenResult =
  | { readonly ok: true; readonly accessToken: string; readonly expiresAt: number; readonly appUserId: string }
  | { readonly ok: false; readonly error: 'unknown_install' | 'reconnect_required' | 'upstream_unavailable' };

export class BadRequest extends Error {}

export abstract class InstallHostBase {
  protected abstract readonly provider: IntegrationProvider;
  /** Dedupe keys of events being processed right now (D-6140-7). */
  protected readonly inFlight = new Set<string>();
  /** The tail of the install and uninstall queue; it never rejects. */
  protected changes: Promise<unknown> = Promise.resolve();

  constructor(
    protected readonly ctx: DurableObjectState,
    protected readonly env: Env,
    protected readonly deps: Deps,
  ) {
    for (const statement of INSTALL_SCHEMA) ctx.storage.sql.exec(statement);
  }

  /** Runs `change` after every earlier install and uninstall has finished. */
  protected exclusive<T>(change: () => Promise<T>): Promise<T> {
    const result = this.changes.then(change);
    this.changes = result.catch(() => undefined);
    return result;
  }

  /**
   * Makes `next` the install of this workspace; call it inside `exclusive`. The account gets its index
   * row first. When that fails nothing has been written here, so an earlier install goes on as it was,
   * and the answer says with `kept` whether there is one. `installed_at` and `updated_at` are set here.
   */
  protected async adopt(next: InstallRow, frame: string): Promise<Response> {
    const previous = this.row();
    const now = this.deps.now();
    try {
      await this.callAccount(next.account_do_id, INTERNAL.integrationInstalled, {
        provider: this.provider, workspaceId: next.workspace_id, workspaceName: next.workspace_name,
        environmentId: next.environment_id, installedAt: now,
      });
    } catch {
      logFrame(frame, next.environment_id, 'publish_failed');
      return json({ error: 'publish_failed', kept: previous !== null }, 502);
    }
    // No await from here to the last write, so the record and the lists change together.
    const replaced = previous !== null && previous.account_do_id !== next.account_do_id ? previous : null;
    if (replaced !== null) this.resetForTakeover();
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO install (id, provider, workspace_id, workspace_name, account_do_id, environment_id, app_user_id,
         installer_id, installer_name, status, access_ct, access_expires_at, refresh_ct, installed_at, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      next.provider, next.workspace_id, next.workspace_name, next.account_do_id, next.environment_id, next.app_user_id,
      next.installer_id, next.installer_name, next.status, next.access_ct, next.access_expires_at, next.refresh_ct, now, now,
    );
    // The installer is always allowed (D-6140-12), so it never also sits in the allowlist.
    this.ctx.storage.sql.exec('DELETE FROM allowlist WHERE user_id = ?', next.installer_id);
    if (replaced !== null) {
      // Last, because an account that lost its row while its record stays could not remove it. A row
      // that stays there by a failure goes when that account next lists its installs.
      try {
        await this.callAccount(replaced.account_do_id, INTERNAL.integrationRemoved, { provider: this.provider, workspaceId: replaced.workspace_id });
      } catch {
        logFrame(frame, replaced.environment_id, 'previous_not_told');
      }
    }
    logFrame(frame, next.environment_id, previous === null ? 'installed' : 'reinstalled');
    return json({ ok: true });
  }

  /** PAN-7697: deletes the connection when nobody signed in again in time. The object's alarm calls it. */
  async endUnrenewed(): Promise<void> {
    await this.exclusive(async () => {
      // A sign-in that was being stored when the alarm came has finished by now.
      const row = this.row();
      const deletesAt = row === null ? null : deletionTime(row);
      if (row === null || deletesAt === null || deletesAt > this.deps.now()) return;
      // The account first: with the record gone nobody would know which account still has the workspace's name.
      try {
        await this.callAccount(row.account_do_id, INTERNAL.integrationRemoved, { provider: this.provider, workspaceId: row.workspace_id });
      } catch {
        logFrame('install-unrenewed', row.environment_id, 'remove_failed');
        return;
      }
      this.wipe();
      logFrame('install-unrenewed', row.environment_id, 'deleted');
    });
  }

  /** D-6140-13: what another overdeck.ai account does not take over with the workspace. */
  protected resetForTakeover(): void {
    this.ctx.storage.sql.exec('DELETE FROM allowlist');
  }

  /** Purges dedupe keys older than the event hold, then reports whether `key` was already handled. */
  protected seenBefore(key: string, now: number): boolean {
    this.ctx.storage.sql.exec('DELETE FROM seen_deliveries WHERE at <= ?', now - INTEGRATION_HOLD_MS);
    return this.ctx.storage.sql.exec<{ key: string }>('SELECT key FROM seen_deliveries WHERE key = ?', key).toArray().length > 0;
  }

  protected status(caller: string | null): Response {
    // Rows stored before they had an alarm get one here (PAN-7696, PAN-7697).
    void expireRows(this.ctx, this.deps.now());
    const row = this.owned(caller);
    return row === null ? json({ error: 'unknown_install' }, 404) : json(this.view(row));
  }

  protected allowlist(caller: string | null, body: Record<string, unknown>): Response {
    const add = body['add'];
    const remove = body['remove'];
    if (!Array.isArray(add) || !Array.isArray(remove)) throw new BadRequest();
    const added = add.map(user);
    const removed = remove.map((id) => {
      if (typeof id !== 'string' || !ID_RE.test(id)) throw new BadRequest();
      return id;
    });
    const row = this.owned(caller);
    if (row === null) return json({ error: 'unknown_install' }, 404);

    const next = new Map(this.allowlistRows().map((u) => [u.id, u.name]));
    for (const id of removed) next.delete(id);
    const toInsert: IntegrationUser[] = [];
    for (const u of added) {
      if (u.id === row.installer_id || next.has(u.id)) continue;
      next.set(u.id, u.name);
      toInsert.push(u);
    }
    if (next.size > INTEGRATION_ALLOWLIST_MAX) return json({ error: 'allowlist_full' }, 409);
    const now = this.deps.now();
    for (const id of removed) this.ctx.storage.sql.exec('DELETE FROM allowlist WHERE user_id = ?', id);
    for (const u of toInsert) this.ctx.storage.sql.exec('INSERT INTO allowlist (user_id, name, added_at) VALUES (?, ?, ?)', u.id, u.name, now);
    return json(this.view(row));
  }

  protected allowed(row: InstallRow, actor: string): boolean {
    if (actor === row.installer_id) return true;
    return this.ctx.storage.sql.exec<{ user_id: string }>('SELECT user_id FROM allowlist WHERE user_id = ?', actor).toArray().length > 0;
  }

  /** Notes a handled event and sets the alarm that deletes its id. Synchronous: callers read on in the same step. */
  protected recordSeen(key: string, now: number): void {
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO seen_deliveries (key, at) VALUES (?, ?)', key, now);
    void expireRows(this.ctx, now);
  }

  protected view(row: InstallRow): IntegrationInstallView {
    const deletesAt = deletionTime(row);
    return {
      provider: this.provider,
      workspaceId: row.workspace_id,
      workspaceName: row.workspace_name,
      environmentId: row.environment_id,
      status: row.status === 'active' ? 'active' : 'reconnect',
      installedAt: row.installed_at,
      installer: { id: row.installer_id, name: row.installer_name },
      allowlist: this.allowlistRows(),
      ...(deletesAt === null ? {} : { deletesAt }),
    };
  }

  protected allowlistRows(): IntegrationUser[] {
    return this.ctx.storage.sql
      .exec<{ user_id: string; name: string }>('SELECT user_id, name FROM allowlist ORDER BY added_at, user_id')
      .toArray()
      .map((r) => ({ id: r.user_id, name: r.name }));
  }

  protected row(): InstallRow | null {
    return this.ctx.storage.sql.exec<InstallRow>('SELECT * FROM install WHERE id = 1').toArray()[0] ?? null;
  }

  /** The install, only when `caller` is the owning account DO. */
  protected owned(caller: string | null): InstallRow | null {
    const row = this.row();
    return row !== null && caller !== null && row.account_do_id === caller ? row : null;
  }

  protected wipe(): void {
    for (const table of ['install', 'allowlist', 'seen_deliveries']) this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
  }

  protected async callAccount(accountDoId: string, path: string, body: unknown): Promise<void> {
    const res = await this.callAccountRaw(accountDoId, path, body);
    await res.body?.cancel();
    if (!res.ok) throw new Error(`account DO ${path} answered ${res.status}`);
  }

  protected callAccountRaw(accountDoId: string, path: string, body: unknown): Promise<Response> {
    const stub = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromString(accountDoId));
    return stub.fetch('https://directory' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
}

/** The associated data a token is encrypted with: `<provider>:<workspaceId>:<kind>`. */
export function aad(provider: IntegrationProvider, workspaceId: string, kind: 'access' | 'refresh'): string {
  return `${provider}:${workspaceId}:${kind}`;
}

export async function readBody(req: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new BadRequest();
  }
  if (!isObject(body)) throw new BadRequest();
  return body;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseJsonObject(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new BadRequest();
  }
  if (!isObject(value)) throw new BadRequest();
  return value;
}

/** The account DO's JSON answer, or {} when it has none. */
export async function readAnswer(res: Response): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await res.json();
    return isObject(value) ? value : {};
  } catch {
    return {};
  }
}

export function field(body: Record<string, unknown>, key: string, re: RegExp): string {
  const value = body[key];
  if (typeof value !== 'string' || !re.test(value)) throw new BadRequest();
  return value;
}

export function name(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128 || CONTROL_RE.test(value)) throw new BadRequest();
  return value;
}

export function user(value: unknown): IntegrationUser {
  if (typeof value !== 'object' || value === null) throw new BadRequest();
  const record = value as Record<string, unknown>;
  return { id: field(record, 'id', ID_RE), name: name(record['name']) };
}

export function secret(value: unknown): string {
  if (typeof value !== 'string' || value === '' || value.length > 4096) throw new BadRequest();
  return value;
}
