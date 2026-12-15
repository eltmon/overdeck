/**
 * The Slack host of the IntegrationInstall Durable Object (PRD PAN-6141 WI-5, WI-6). Web APIs only;
 * index.ts wraps it in the `cloudflare:workers` class and picks it with `installHostFor`.
 *
 * One instance per Slack workspace, keyed `INSTALLS.idFromName("slack:" + teamId)`. It extends
 * `InstallHostBase` (install-base.ts), which owns the record, ownership, the allowlist and the dedupe
 * table; this class adds what is Slack's own:
 *
 * - `/install` stores the bot token only as AES-256-GCM ciphertext bound to `slack:<team>:access`,
 *   with no expiry and no refresh token (token rotation stays off).
 * - `/token` hands the target machine the bot token with a one-hour lease (D-9). `forceRefresh`
 *   asks `auth.test`: a dead token marks the install `reconnect`; an unreachable Slack answers 502
 *   and changes nothing.
 * - `/uninstall` calls `apps.uninstall` when asked to revoke (D-12).
 * - `/revoked` (a signed `app_uninstalled` or bot `tokens_revoked`, D-10) deletes the install unless
 *   the event is older than it.
 * - `slack_threads` holds the bound threads (D-18); `wipe()` empties it with the rest.
 *
 * `/token`, `/status`, `/allowlist` and `/uninstall` answer 404 `unknown_install` unless the caller's
 * `HDR_ACCOUNT_DO` names the owning account DO. Logs carry outcome codes only.
 */
import type { Deps, Env, SlackConfig } from '../env.ts';
import { HDR_ACCOUNT_DO, HDR_PROVIDER, INSTALL_PATHS, INTERNAL, parseSlackConfig } from '../env.ts';
import { json } from '../http.ts';
import { logFrame } from '../log.ts';
import type { InstallRow } from './install-base.ts';
import { aad, ACCOUNT_DO_ID_RE, BadRequest, field, ID_RE, InstallHostBase, name, readBody, secret, user } from './install-base.ts';
import type { IntegrationInstallHost } from './install.ts';
import type { SlackApiContext } from './slack-api.ts';
import { SlackUnavailable, slackTokenAlive, uninstallSlackApp } from './slack-api.ts';
import type { TokenKeySet } from './token-crypto.ts';
import { decryptToken, encryptToken, parseTokenKeys } from './token-crypto.ts';

const PROVIDER = 'slack';

/** D-9: how long a handed-out bot token is good for on the machine. */
export const SLACK_TOKEN_LEASE_MS = 3_600_000;

export const SLACK_THREADS_SCHEMA = 'CREATE TABLE IF NOT EXISTS slack_threads (key TEXT PRIMARY KEY, at INTEGER NOT NULL)';

interface Slack {
  readonly config: SlackConfig;
  readonly keys: TokenKeySet;
  readonly api: SlackApiContext;
}

/** Slack's host for a request that names it, created on first use; Linear's host for everything else. */
export function installHostFor(
  req: Request,
  linear: IntegrationInstallHost,
  slack: () => SlackInstallHost,
): IntegrationInstallHost | SlackInstallHost {
  return req.headers.get(HDR_PROVIDER) === 'slack' ? slack() : linear;
}

export class SlackInstallHost extends InstallHostBase {
  protected readonly provider = PROVIDER;

  constructor(ctx: DurableObjectState, env: Env, deps: Deps) {
    super(ctx, env, deps);
    ctx.storage.sql.exec(SLACK_THREADS_SCHEMA);
  }

  async fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (req.method !== 'POST') return json({ error: 'not_found' }, 404);
    const slack = this.slack();
    if (slack === null) return json({ error: 'integration_not_configured' }, 503);
    try {
      switch (pathname) {
        case INSTALL_PATHS.install: return await this.install(slack, await readBody(req));
        case INSTALL_PATHS.token: return await this.token(slack, req.headers.get(HDR_ACCOUNT_DO), await readBody(req));
        case INSTALL_PATHS.status: return this.status(req.headers.get(HDR_ACCOUNT_DO));
        case INSTALL_PATHS.allowlist: return this.allowlist(req.headers.get(HDR_ACCOUNT_DO), await readBody(req));
        case INSTALL_PATHS.uninstall: return await this.uninstall(slack, req.headers.get(HDR_ACCOUNT_DO), await readBody(req));
        case INSTALL_PATHS.revoked: return await this.revoked(await readBody(req));
        default: return json({ error: 'not_found' }, 404);
      }
    } catch (err) {
      if (err instanceof BadRequest) return json({ error: 'bad_request' }, 400);
      logFrame(`slack-install${pathname}`, null, 'internal_error');
      return json({ error: 'internal_error' }, 500);
    }
  }

  /** Also empties the bound threads. */
  protected override wipe(): void {
    super.wipe();
    this.ctx.storage.sql.exec('DELETE FROM slack_threads');
  }

  private async install(slack: Slack, body: Record<string, unknown>): Promise<Response> {
    const accountDoId = field(body, 'accountDoId', ACCOUNT_DO_ID_RE);
    const environmentId = field(body, 'environmentId', ID_RE);
    const workspaceId = field(body, 'workspaceId', ID_RE);
    const workspaceName = name(body['workspaceName']);
    const appUserId = field(body, 'appUserId', ID_RE);
    const installer = user(body['installer']);
    const accessToken = secret(body['accessToken']);

    const previous = this.row();
    if (previous !== null && previous.account_do_id !== accountDoId) {
      // D-6140-13: another overdeck.ai account replaces the install; the allowlist resets, and so do
      // the threads the previous account's machine was working in.
      await this.callAccount(previous.account_do_id, INTERNAL.integrationRemoved, { provider: PROVIDER, workspaceId: previous.workspace_id });
      this.ctx.storage.sql.exec('DELETE FROM allowlist');
      this.ctx.storage.sql.exec('DELETE FROM slack_threads');
    }
    const now = this.deps.now();
    const accessCt = await encryptToken(slack.keys, accessToken, aad(PROVIDER, workspaceId, 'access'), this.deps.randomBytes);
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO install (id, provider, workspace_id, workspace_name, account_do_id, environment_id, app_user_id,
         installer_id, installer_name, status, access_ct, access_expires_at, refresh_ct, installed_at, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, NULL, ?, ?)`,
      PROVIDER, workspaceId, workspaceName, accountDoId, environmentId, appUserId,
      installer.id, installer.name, accessCt, now, now,
    );
    // The installer is always allowed (D-6140-12), so it never also sits in the allowlist.
    this.ctx.storage.sql.exec('DELETE FROM allowlist WHERE user_id = ?', installer.id);
    await this.callAccount(accountDoId, INTERNAL.integrationInstalled, {
      provider: PROVIDER, workspaceId, workspaceName, environmentId, installedAt: now,
    });
    logFrame('slack-install', environmentId, previous === null ? 'installed' : 'reinstalled');
    return json({ ok: true });
  }

  private async token(slack: Slack, caller: string | null, body: Record<string, unknown>): Promise<Response> {
    const environmentId = field(body, 'environmentId', ID_RE);
    const forceRefresh = body['forceRefresh'] === true;
    const row = this.owned(caller);
    if (row === null) return json({ error: 'unknown_install' }, 404);
    if (row.environment_id !== environmentId) return json({ error: 'not_target_machine' }, 403);
    const result = await this.currentToken(slack, forceRefresh);
    // The install may have been replaced or moved while auth.test was in flight: check again.
    const after = this.owned(caller);
    if (after === null) return json({ error: 'unknown_install' }, 404);
    if (after.environment_id !== environmentId) return json({ error: 'not_target_machine' }, 403);
    if (result.ok) {
      return json({ accessToken: result.accessToken, expiresAt: this.deps.now() + SLACK_TOKEN_LEASE_MS, appUserId: after.app_user_id });
    }
    return json({ error: result.error }, result.error === 'reconnect_required' ? 409 : result.error === 'unknown_install' ? 404 : 502);
  }

  /**
   * The bot token, re-encrypted under the newest key when it was read with an older one. With
   * `forceRefresh` it is checked with `auth.test` first (D-9).
   */
  protected async currentToken(
    slack: Slack,
    forceRefresh: boolean,
  ): Promise<{ ok: true; accessToken: string } | { ok: false; error: 'unknown_install' | 'reconnect_required' | 'upstream_unavailable' }> {
    const row = this.row();
    if (row === null) return { ok: false, error: 'unknown_install' };
    if (row.status !== 'active' || row.access_ct === null) return { ok: false, error: 'reconnect_required' };
    const access = await decryptToken(slack.keys, row.access_ct, aad(PROVIDER, row.workspace_id, 'access'));
    if (access.stale) await this.reEncryptAccess(slack, row, access.plaintext);
    if (!forceRefresh) return { ok: true, accessToken: access.plaintext };
    let alive: boolean;
    try {
      alive = await slackTokenAlive(slack.api, access.plaintext);
    } catch (err) {
      if (!(err instanceof SlackUnavailable)) throw err;
      logFrame('slack-token', row.environment_id, 'upstream_unavailable');
      return { ok: false, error: 'upstream_unavailable' };
    }
    if (alive) return { ok: true, accessToken: access.plaintext };
    await this.markReconnect(row);
    return { ok: false, error: 'reconnect_required' };
  }

  /**
   * Slack calls the bot token dead: keep the record and allowlist, clear the ciphertext and tell the
   * account's machines. A row replaced since `row` was read is left alone.
   */
  protected async markReconnect(row: InstallRow): Promise<void> {
    this.ctx.storage.sql.exec(
      `UPDATE install SET status = 'reconnect', access_ct = NULL, updated_at = ? WHERE id = 1 AND account_do_id = ? AND installed_at = ?`,
      this.deps.now(),
      row.account_do_id,
      row.installed_at,
    );
    logFrame('slack-token', row.environment_id, 'reconnect');
    try {
      await this.callAccount(row.account_do_id, INTERNAL.integrationNotify, {});
    } catch {
      logFrame('slack-token', row.environment_id, 'notify_failed');
    }
  }

  private async uninstall(slack: Slack, caller: string | null, body: Record<string, unknown>): Promise<Response> {
    const environmentId = body['environmentId'];
    if (environmentId !== null && (typeof environmentId !== 'string' || !ID_RE.test(environmentId))) throw new BadRequest();
    const revoke = body['revoke'] === true;
    const row = this.owned(caller);
    if (row === null) return json({ error: 'unknown_install' }, 404);
    if (environmentId !== null && row.environment_id !== environmentId) return json({ ok: true, removed: false });
    if (revoke && row.access_ct !== null) {
      try {
        const access = await decryptToken(slack.keys, row.access_ct, aad(PROVIDER, row.workspace_id, 'access'));
        await uninstallSlackApp(slack.api, access.plaintext);
      } catch {
        // An unreadable token cannot remove the app; the install is deleted below either way.
      }
    }
    this.wipe();
    logFrame('slack-uninstall', row.environment_id, revoke ? 'revoked' : 'removed');
    return json({ ok: true, removed: true });
  }

  /**
   * A signed `app_uninstalled`, or `tokens_revoked` naming a bot token (D-10). An event from before
   * the install (`eventTimeMs + 999 < installed_at`) is a late retry from before a reinstall and
   * changes nothing. A failed account call answers 500 and keeps the row, so Slack's retry finishes.
   */
  private async revoked(body: Record<string, unknown>): Promise<Response> {
    const eventTimeMs = body['eventTimeMs'];
    if (typeof eventTimeMs !== 'number' || !Number.isSafeInteger(eventTimeMs) || eventTimeMs < 0) throw new BadRequest();
    const row = this.row();
    if (row === null) return json({ outcome: 'not_installed' });
    if (eventTimeMs + 999 < row.installed_at) {
      logFrame('slack-revoked', row.environment_id, 'stale');
      return json({ outcome: 'stale' });
    }
    try {
      await this.callAccount(row.account_do_id, INTERNAL.integrationRemoved, { provider: PROVIDER, workspaceId: row.workspace_id });
    } catch {
      logFrame('slack-revoked', row.environment_id, 'remove_failed');
      return json({ error: 'remove_failed' }, 500);
    }
    this.wipe();
    logFrame('slack-revoked', row.environment_id, 'deleted');
    return json({ outcome: 'deleted' });
  }

  private async reEncryptAccess(slack: Slack, row: InstallRow, plaintext: string): Promise<void> {
    const ct = await encryptToken(slack.keys, plaintext, aad(PROVIDER, row.workspace_id, 'access'), this.deps.randomBytes);
    this.ctx.storage.sql.exec('UPDATE install SET access_ct = ? WHERE id = 1 AND access_ct = ?', ct, row.access_ct);
  }

  private slack(): Slack | null {
    const config = parseSlackConfig(this.env);
    if (config === null) return null;
    const keys = parseTokenKeys(config.tokenKeysRaw);
    return keys === null ? null : { config, keys, api: { fetch: this.deps.fetch, config } };
  }
}
