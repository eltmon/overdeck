/**
 * The Jira host of the IntegrationInstall Durable Object (PRD PAN-6924 WI-3, D-6, D-7, D-11). Web APIs
 * only; index.ts wraps it in the `cloudflare:workers` class and picks it with `installHostFor`.
 *
 * One instance per grant, keyed `INSTALLS.idFromName("jira:" + workspaceId)`, where `workspaceId` is
 * `jiraWorkspaceId` (jira-routes.ts): one person, on one target machine of one overdeck.ai account, at
 * one Jira site. An existing key therefore never changes owner, machine, person or site, and an
 * install that would change one is refused. Jira differs from the other hosts in three ways:
 *
 * - `/install` writes both tokens as AES-256-GCM ciphertext bound to `jira:<workspaceId>:<kind>`, with
 *   expiry, metadata and revision in one transaction, then publishes the index row. If the account DO
 *   refuses (for instance because the machine left, D-7), the previous grant comes back, or a
 *   first-time grant is wiped. Installs and uninstalls run one at a time, so neither can interleave
 *   with that.
 * - `/status` and `/uninstall` need no Jira secrets (D-6): disconnecting never depends on Atlassian.
 *   Atlassian offers no revoke call, so `/uninstall` only deletes Overdeck's copy.
 * - There are no events and no allowlist: those paths answer 404.
 *
 * `/token` hands the target machine an access token, refreshed first when it is near its expiry or
 * when asked. Atlassian rotates the refresh token on every use, so callers share one refresh per
 * revision, and its result counts only while the refresh token and the revision it started from are
 * still the stored ones: a disconnect or a new sign-in always wins. A dead or incomplete pair clears
 * both tokens and marks the grant `reconnect`; an outage or a service fault changes nothing (D-4).
 * Without a new sign-in the object's alarm deletes the grant 30 days later (PAN-7697).
 *
 * The shared row holds the site in `workspace_name`; `app_user_id` and `installer_name` hold no
 * Atlassian account id or name (PAN-6978) and `installer_id` holds the workspace key instead of a hash
 * of the account id, because the key already covers the person. `jira_meta` holds the cloudId and a
 * revision that only ever grows, also across an uninstall, so a late answer about an old grant can be
 * told from the current one.
 * Logs carry outcome codes only.
 */
import type { IntegrationInstallView } from '../../../../packages/contracts/src/connect.ts';
import type { Deps, Env } from '../env.ts';
import { HDR_ACCOUNT_DO, INSTALL_PATHS, INTERNAL, parseJiraConfig } from '../env.ts';
import { json } from '../http.ts';
import { logFrame } from '../log.ts';
import type { InstallRow, TokenResult } from './install-base.ts';
import { aad, ACCOUNT_DO_ID_RE, BadRequest, field, ID_RE, InstallHostBase, readBody } from './install-base.ts';
import { expireRows } from './install-expiry.ts';
import { REFRESH_MARGIN_MS } from './install.ts';
import type { JiraApiContext } from './jira-api.ts';
import { canonicalJiraOrigin, JIRA_CLOUD_ID_RE, JIRA_TOKEN_RE, refreshJiraTokens } from './jira-api.ts';
import type { TokenKeySet } from './token-crypto.ts';
import { decryptToken, encryptToken, parseTokenKeys } from './token-crypto.ts';

const PROVIDER = 'jira';
const WORKSPACE_ID_RE = /^[0-9a-f]{64}$/;
/** PAN-6978: overdeck.ai keeps no Atlassian name or account id. The shared row and view need values, so these stand in. */
const NO_ACCOUNT_ID = '';
const NO_NAME = 'Jira user';

export const JIRA_META_SCHEMA =
  'CREATE TABLE IF NOT EXISTS jira_meta (id INTEGER PRIMARY KEY CHECK (id = 1), cloud_id TEXT, revision INTEGER NOT NULL)';

interface Jira {
  readonly keys: TokenKeySet;
  readonly api: JiraApiContext;
}

interface JiraMeta {
  readonly cloudId: string | null;
  readonly revision: number;
}

export class JiraInstallHost extends InstallHostBase {
  protected readonly provider = PROVIDER;
  /** The refresh in flight and the revision it started from. */
  private refreshing: { readonly revision: number; readonly result: Promise<TokenResult> } | null = null;

  constructor(ctx: DurableObjectState, env: Env, deps: Deps) {
    super(ctx, env, deps);
    ctx.storage.sql.exec(JIRA_META_SCHEMA);
  }

  async fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (req.method !== 'POST') return json({ error: 'not_found' }, 404);
    const caller = req.headers.get(HDR_ACCOUNT_DO);
    try {
      switch (pathname) {
        case INSTALL_PATHS.install: return await this.install(await readBody(req));
        case INSTALL_PATHS.token: return await this.token(caller, await readBody(req));
        case INSTALL_PATHS.status: return this.status(caller);
        case INSTALL_PATHS.uninstall: {
          const body = await readBody(req);
          return await this.exclusive(async () => this.uninstall(caller, body));
        }
        default: return json({ error: 'not_found' }, 404);
      }
    } catch (err) {
      if (err instanceof BadRequest) return json({ error: 'bad_request' }, 400);
      logFrame(`jira-install${pathname}`, null, 'internal_error');
      return json({ error: 'internal_error' }, 500);
    }
  }

  protected override view(row: InstallRow): IntegrationInstallView {
    const { cloudId } = this.meta();
    return { ...super.view(row), ...(cloudId === null ? {} : { jira: { site: row.workspace_name, cloudId } }) };
  }

  /** Deletes the grant and everything about it except the revision, which moves on. */
  protected override wipe(): void {
    this.ctx.storage.transactionSync(() => {
      super.wipe();
      this.writeMeta(null);
    });
  }

  private async install(body: Record<string, unknown>): Promise<Response> {
    const jira = this.jira();
    if (jira === null) return json({ error: 'integration_not_configured' }, 503);
    const accountDoId = field(body, 'accountDoId', ACCOUNT_DO_ID_RE);
    const environmentId = field(body, 'environmentId', ID_RE);
    const workspaceId = field(body, 'workspaceId', WORKSPACE_ID_RE);
    const cloudId = field(body, 'cloudId', JIRA_CLOUD_ID_RE);
    const site = canonicalJiraOrigin(body['site']);
    if (site === null || site !== body['site']) throw new BadRequest();
    const accessToken = field(body, 'accessToken', JIRA_TOKEN_RE);
    const refreshToken = field(body, 'refreshToken', JIRA_TOKEN_RE);
    const expiresIn = body['expiresIn'];
    if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) throw new BadRequest();

    const now = this.deps.now();
    const next: InstallRow = {
      provider: PROVIDER, workspace_id: workspaceId, workspace_name: site,
      account_do_id: accountDoId, environment_id: environmentId,
      app_user_id: NO_ACCOUNT_ID, installer_id: workspaceId, installer_name: NO_NAME,
      status: 'active',
      access_ct: await encryptToken(jira.keys, accessToken, aad(PROVIDER, workspaceId, 'access'), this.deps.randomBytes),
      access_expires_at: Math.floor(now + expiresIn * 1000),
      refresh_ct: await encryptToken(jira.keys, refreshToken, aad(PROVIDER, workspaceId, 'refresh'), this.deps.randomBytes),
      installed_at: now, updated_at: now,
    };
    return this.exclusive(() => this.replace(next, cloudId));
  }

  /** Stores the grant, publishes it to the account, and undoes the store when publishing fails. */
  private async replace(next: InstallRow, cloudId: string): Promise<Response> {
    const previous = this.row();
    const previousCloudId = this.meta().cloudId;
    if (previous !== null && !sameGrant(previous, previousCloudId, next, cloudId)) {
      logFrame('jira-install', next.environment_id, 'conflict');
      return json({ error: 'conflict' }, 409);
    }
    this.store(next, cloudId);
    try {
      await this.callAccount(next.account_do_id, INTERNAL.integrationInstalled, {
        provider: PROVIDER, workspaceId: next.workspace_id, workspaceName: next.workspace_name,
        environmentId: next.environment_id, installedAt: next.installed_at,
      });
    } catch {
      if (previous === null) this.wipe();
      else {
        this.store(previous, previousCloudId);
        // The alarm of a grant that waits for a new sign-in may have come while the new one was stored (PAN-7697).
        void expireRows(this.ctx, this.deps.now());
      }
      logFrame('jira-install', next.environment_id, previous === null ? 'publish_failed_wiped' : 'publish_failed_restored');
      return json({ error: 'publish_failed' }, 502);
    }
    logFrame('jira-install', next.environment_id, previous === null ? 'installed' : 'reinstalled');
    return json({ ok: true });
  }

  /** Writes the whole grant and the next revision together. */
  private store(row: InstallRow, cloudId: string | null): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO install (id, provider, workspace_id, workspace_name, account_do_id, environment_id, app_user_id,
           installer_id, installer_name, status, access_ct, access_expires_at, refresh_ct, installed_at, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.provider, row.workspace_id, row.workspace_name, row.account_do_id, row.environment_id, row.app_user_id,
        row.installer_id, row.installer_name, row.status, row.access_ct, row.access_expires_at, row.refresh_ct,
        row.installed_at, row.updated_at,
      );
      this.writeMeta(cloudId);
    });
  }

  private async token(caller: string | null, body: Record<string, unknown>): Promise<Response> {
    const jira = this.jira();
    if (jira === null) return json({ error: 'integration_not_configured' }, 503);
    const environmentId = field(body, 'environmentId', ID_RE);
    const refused = this.refusal(caller, environmentId);
    if (refused !== null) return refused;
    // A grant that is still being published may yet be undone.
    await this.changes;
    const result = await this.currentToken(jira, body['forceRefresh'] === true);
    // The grant may have been removed while this waited: check again.
    const refusedNow = this.refusal(caller, environmentId);
    if (refusedNow !== null) return refusedNow;
    if (result.ok) return json({ accessToken: result.accessToken, expiresAt: result.expiresAt, appUserId: result.appUserId });
    return json({ error: result.error }, result.error === 'unknown_install' ? 404 : result.error === 'reconnect_required' ? 409 : 502);
  }

  /** Only the owning account, and only for the machine the grant was made on. */
  private refusal(caller: string | null, environmentId: string): Response | null {
    const row = this.owned(caller);
    if (row === null) return json({ error: 'unknown_install' }, 404);
    return row.environment_id === environmentId ? null : json({ error: 'not_target_machine' }, 403);
  }

  private async currentToken(jira: Jira, forceRefresh: boolean): Promise<TokenResult> {
    const row = this.row();
    if (row !== null && row.status === 'active' && (forceRefresh || (row.access_expires_at ?? 0) - this.deps.now() <= REFRESH_MARGIN_MS)) {
      return this.refreshOnce(jira, row);
    }
    return this.storedToken(jira);
  }

  /** The stored access token as it is, re-encrypted under the newest key when it was read with an older one. */
  private async storedToken(jira: Jira): Promise<TokenResult> {
    const row = this.row();
    if (row === null) return { ok: false, error: 'unknown_install' };
    if (row.status !== 'active' || row.access_ct === null || row.access_expires_at === null) return { ok: false, error: 'reconnect_required' };
    const access = await decryptToken(jira.keys, row.access_ct, aad(PROVIDER, row.workspace_id, 'access'));
    if (access.stale) {
      const ct = await encryptToken(jira.keys, access.plaintext, aad(PROVIDER, row.workspace_id, 'access'), this.deps.randomBytes);
      this.ctx.storage.sql.exec('UPDATE install SET access_ct = ? WHERE id = 1 AND access_ct = ?', ct, row.access_ct);
    }
    return { ok: true, accessToken: access.plaintext, expiresAt: row.access_expires_at, appUserId: row.app_user_id };
  }

  /** Joins the refresh of this revision, or starts one. No await separates the check from the assignment. */
  private refreshOnce(jira: Jira, row: InstallRow): Promise<TokenResult> {
    const { revision } = this.meta();
    if (this.refreshing?.revision === revision) return this.refreshing.result;
    const started = { revision, result: this.refresh(jira, row, revision) };
    this.refreshing = started;
    const clear = (): void => {
      if (this.refreshing === started) this.refreshing = null;
    };
    started.result.then(clear, clear);
    return started.result;
  }

  private async refresh(jira: Jira, row: InstallRow, revision: number): Promise<TokenResult> {
    const refreshCt = row.refresh_ct;
    if (refreshCt === null) return { ok: false, error: 'reconnect_required' };
    const refreshToken = (await decryptToken(jira.keys, refreshCt, aad(PROVIDER, row.workspace_id, 'refresh'))).plaintext;
    let answer = await refreshJiraTokens(jira.api, refreshToken);
    // D-4: Atlassian accepts a spent refresh token again for 10 minutes, so a lost answer is retried once with it.
    if (answer.kind === 'unavailable' && answer.retry) answer = await refreshJiraTokens(jira.api, refreshToken);

    if (answer.kind === 'unavailable' || answer.kind === 'service_fault') {
      logFrame('jira-refresh', row.environment_id, answer.kind === 'unavailable' ? 'unavailable' : `service_fault_${answer.status}`);
      return { ok: false, error: 'upstream_unavailable' };
    }
    if (answer.kind !== 'ok') {
      if (!this.commitRefresh(refreshCt, revision, 'reconnect', null, null, null)) return this.storedToken(jira);
      void expireRows(this.ctx, this.deps.now());
      logFrame('jira-refresh', row.environment_id, `reconnect_${answer.kind}`);
      try {
        await this.callAccount(row.account_do_id, INTERNAL.integrationNotify, {});
      } catch {
        logFrame('jira-refresh', row.environment_id, 'notify_failed');
      }
      return { ok: false, error: 'reconnect_required' };
    }

    const { accessToken } = answer.value;
    // Encrypt before the guarded write, so no await separates its check from its update.
    const accessCt = await encryptToken(jira.keys, accessToken, aad(PROVIDER, row.workspace_id, 'access'), this.deps.randomBytes);
    const nextRefreshCt = await encryptToken(jira.keys, answer.value.refreshToken, aad(PROVIDER, row.workspace_id, 'refresh'), this.deps.randomBytes);
    const expiresAt = Math.floor(this.deps.now() + answer.value.expiresIn * 1000);
    if (!this.commitRefresh(refreshCt, revision, 'active', accessCt, expiresAt, nextRefreshCt)) {
      logFrame('jira-refresh', row.environment_id, 'superseded');
      return this.storedToken(jira);
    }
    logFrame('jira-refresh', row.environment_id, 'refreshed');
    return { ok: true, accessToken, expiresAt, appUserId: row.app_user_id };
  }

  /**
   * Writes a refresh outcome and the next revision, only while the refresh token and the revision the
   * refresh started from are still stored. False means a disconnect or a new sign-in won.
   */
  private commitRefresh(
    refreshCt: string, revision: number,
    status: 'active' | 'reconnect', accessCt: string | null, expiresAt: number | null, nextRefreshCt: string | null,
  ): boolean {
    return this.ctx.storage.transactionSync(() => {
      const meta = this.meta();
      if (meta.revision !== revision || this.row()?.refresh_ct !== refreshCt) return false;
      this.ctx.storage.sql.exec(
        `UPDATE install SET status = ?, access_ct = ?, access_expires_at = ?, refresh_ct = ?, updated_at = ?
         WHERE id = 1 AND refresh_ct = ? AND (SELECT revision FROM jira_meta WHERE id = 1) = ?`,
        status, accessCt, expiresAt, nextRefreshCt, this.deps.now(), refreshCt, revision,
      );
      this.writeMeta(meta.cloudId);
      return true;
    });
  }

  /** `environmentId` null is the account's own teardown; a machine id must be the target's. */
  private uninstall(caller: string | null, body: Record<string, unknown>): Response {
    const environmentId = body['environmentId'];
    if (environmentId !== null && (typeof environmentId !== 'string' || !ID_RE.test(environmentId))) throw new BadRequest();
    const row = this.owned(caller);
    if (row === null) return json({ error: 'unknown_install' }, 404);
    if (environmentId !== null && row.environment_id !== environmentId) return json({ ok: true, removed: false });
    this.wipe();
    logFrame('jira-uninstall', row.environment_id, 'removed');
    // The account object keeps an entry that is newer than the grant removed here (PAN-7695 D-4).
    return json({ ok: true, removed: true, installedAt: row.installed_at });
  }

  private meta(): JiraMeta {
    const row = this.ctx.storage.sql
      .exec<{ cloud_id: string | null; revision: number }>('SELECT cloud_id, revision FROM jira_meta WHERE id = 1')
      .toArray()[0];
    return row === undefined ? { cloudId: null, revision: 0 } : { cloudId: row.cloud_id, revision: row.revision };
  }

  /** Sets the cloudId and moves the revision on; call it inside the transaction it belongs to. */
  private writeMeta(cloudId: string | null): void {
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO jira_meta (id, cloud_id, revision) VALUES (1, ?, ?)', cloudId, this.meta().revision + 1);
  }

  private jira(): Jira | null {
    const config = parseJiraConfig(this.env);
    if (config === null) return null;
    const keys = parseTokenKeys(config.tokenKeysRaw);
    return keys === null ? null : { keys, api: { fetch: this.deps.fetch, config } };
  }
}

/** The parts of the key; the key is their hash, so a difference means a wrong or forged call. The key already covers the person. */
function sameGrant(previous: InstallRow, previousCloudId: string | null, next: InstallRow, cloudId: string): boolean {
  return previous.workspace_id === next.workspace_id
    && previous.account_do_id === next.account_do_id
    && previous.environment_id === next.environment_id
    && previousCloudId === cloudId;
}
