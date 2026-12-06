/**
 * The IntegrationInstall Durable Object host (PRD PAN-6140 WI-5, sections 7.2 and 8). Web APIs only;
 * index.ts wraps it in the `cloudflare:workers` class.
 *
 * One instance per provider workspace, keyed `INSTALLS.idFromName("linear:" + organizationId)`
 * (D-6140-1). It holds the install record, the encrypted tokens (D-6140-16) and the allowlist, and it
 * is the only place that refreshes the workspace's tokens: one in-memory single-flight promise stops
 * two callers from spending one refresh token twice (FR-6).
 *
 * Paths (section 8): `/install`, `/token`, `/status`, `/allowlist`, `/uninstall`, `/revoked`, `/event`
 * and `/expired`. `/event` answers before any Linear call (D-6140-5): it dedupes (D-6140-7),
 * authorizes the actor (D-6140-4), forwards the envelope to the account DO, and only then posts the
 * fixed status reply (FR-10) inside `ctx.waitUntil`.
 * `/token`, `/status`, `/allowlist` and `/uninstall` answer 404 `unknown_install` unless the caller's
 * `HDR_ACCOUNT_DO` names the owning account DO.
 */
import type { IntegrationEventEnvelope, IntegrationInstallView, IntegrationUser } from '../../../../packages/contracts/src/connect.ts';
import { INTEGRATION_ALLOWLIST_MAX, INTEGRATION_HOLD_MS } from '../../../../packages/contracts/src/connect.ts';
import type { Deps, Env, LinearConfig } from '../env.ts';
import { HDR_ACCOUNT_DO, INSTALL_PATHS, INTERNAL, parseLinearConfig } from '../env.ts';
import { json } from '../http.ts';
import { bytesToBase64 } from '../inbox.ts';
import { logFrame } from '../log.ts';
import type { LinearActivityContent, LinearApiContext } from './linear-api.ts';
import { createActivity, graphql, LinearGraphqlError, LinearUnauthorized, LinearUnavailable, refreshTokens, revokeToken } from './linear-api.ts';
import type { TokenKeySet } from './token-crypto.ts';
import { decryptToken, encryptToken, parseTokenKeys } from './token-crypto.ts';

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

/** A stored access token this close to expiry is refreshed before it is handed out (FR-6). */
export const REFRESH_MARGIN_MS = 300_000;

const PROVIDER = 'linear';
const ID_RE = /^[0-9A-Za-z_-]{1,64}$/;
const ACCOUNT_DO_ID_RE = /^[0-9a-f]{64}$/;
// eslint-disable-next-line no-control-regex -- names must not carry control characters
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

interface InstallRow extends Record<string, SqlStorageValue> {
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

interface Linear {
  readonly config: LinearConfig;
  readonly keys: TokenKeySet;
  readonly api: LinearApiContext;
}

export type TokenResult =
  | { readonly ok: true; readonly accessToken: string; readonly expiresAt: number; readonly appUserId: string }
  | { readonly ok: false; readonly error: 'unknown_install' | 'reconnect_required' | 'upstream_unavailable' };

/** The outcome of one refresh, shared by every caller that joined it. */
type RefreshResult = TokenResult | { readonly ok: false; readonly error: 'invalid_grant' };

class BadRequest extends Error {}

/** FR-7 and FR-10: the fixed texts the Worker posts into a Linear agent session. */
export const STATUS_TEXT = {
  refused: (installer: string) =>
    `Only people on this workspace's Overdeck allowlist can use Overdeck here. Ask ${installer} to add you in Overdeck Settings → Anywhere → Integrations.`,
  sent: (label: string) => `Sent to ${label}.`,
  queuedCreated: (label: string) => `Queued: ${label} is offline. Work starts when it reconnects (within 24 hours).`,
  queuedPrompted: (label: string) => `Queued: ${label} is offline. Your reply is delivered when it reconnects.`,
  full: (label: string) => `Overdeck's queue for ${label} is full, so this was not delivered. Try again later.`,
  unknownMachine: 'The machine this workspace was installed for is no longer signed in. Reinstall Overdeck from Settings → Anywhere → Integrations.',
  expired: (label: string) => `${label} did not reconnect within 24 hours, so nothing ran. Delegate the issue again once it is online.`,
} as const;

/** Used in a status text when the account DO's answer names no machine label. */
const FALLBACK_LABEL = 'the target machine';

export class IntegrationInstallHost {
  private refreshing: Promise<RefreshResult> | null = null;
  /** Dedupe keys of events being processed right now (D-6140-7). */
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly deps: Deps,
  ) {
    for (const statement of INSTALL_SCHEMA) ctx.storage.sql.exec(statement);
  }

  async fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (req.method !== 'POST') return json({ error: 'not_found' }, 404);
    const linear = this.linear();
    if (linear === null) return json({ error: 'integration_not_configured' }, 503);
    try {
      switch (pathname) {
        case INSTALL_PATHS.install: return await this.install(linear, await readBody(req));
        case INSTALL_PATHS.token: return await this.token(linear, req.headers.get(HDR_ACCOUNT_DO), await readBody(req));
        case INSTALL_PATHS.status: return this.status(req.headers.get(HDR_ACCOUNT_DO));
        case INSTALL_PATHS.allowlist: return this.allowlist(req.headers.get(HDR_ACCOUNT_DO), await readBody(req));
        case INSTALL_PATHS.uninstall: return await this.uninstall(linear, req.headers.get(HDR_ACCOUNT_DO), await readBody(req));
        case INSTALL_PATHS.revoked: return this.revoked(linear, await readBody(req));
        case INSTALL_PATHS.event: return await this.event(linear, await readBody(req));
        case INSTALL_PATHS.expired: return this.expired(linear, await readBody(req));
        default: return json({ error: 'not_found' }, 404);
      }
    } catch (err) {
      if (err instanceof BadRequest) return json({ error: 'bad_request' }, 400);
      logFrame(`install${pathname}`, null, 'internal_error');
      return json({ error: 'internal_error' }, 500);
    }
  }

  /**
   * The current access token, refreshed first when it is within `REFRESH_MARGIN_MS` of expiry or
   * `forceRefresh` is set. A refused refresh marks the install `reconnect` (D-6140-15).
   */
  async currentToken(linear: Linear, forceRefresh: boolean): Promise<TokenResult> {
    const row = this.row();
    if (row === null) return { ok: false, error: 'unknown_install' };
    if (row.status !== 'active' || row.access_ct === null || row.access_expires_at === null) return { ok: false, error: 'reconnect_required' };
    if (!forceRefresh && row.access_expires_at - this.deps.now() > REFRESH_MARGIN_MS) {
      const access = await decryptToken(linear.keys, row.access_ct, aad(row.workspace_id, 'access'));
      if (access.stale) await this.reEncryptAccess(linear, row, access.plaintext);
      return { ok: true, accessToken: access.plaintext, expiresAt: row.access_expires_at, appUserId: row.app_user_id };
    }
    const result = await this.refreshOnce(linear);
    return result.ok || result.error !== 'invalid_grant' ? result : { ok: false, error: 'reconnect_required' };
  }

  /** Joins the refresh in flight, or starts one. No await separates the check from the assignment. */
  private refreshOnce(linear: Linear): Promise<RefreshResult> {
    if (this.refreshing === null) {
      this.refreshing = this.refresh(linear).finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async refresh(linear: Linear): Promise<RefreshResult> {
    const row = this.row();
    if (row === null) return { ok: false, error: 'unknown_install' };
    if (row.status !== 'active' || row.refresh_ct === null) return { ok: false, error: 'reconnect_required' };
    const refreshCt = row.refresh_ct;
    const refreshToken = (await decryptToken(linear.keys, refreshCt, aad(row.workspace_id, 'refresh'))).plaintext;
    let answer: Awaited<ReturnType<typeof refreshTokens>> | null = null;
    // A lost answer may be retried with the same refresh token (Linear's 30-minute window, D-6140-15).
    for (let attempt = 0; attempt < 2 && answer === null; attempt++) {
      try {
        answer = await refreshTokens(linear.api, refreshToken);
      } catch (err) {
        if (!(err instanceof LinearUnavailable)) throw err;
      }
    }
    if (answer === null) {
      logFrame('install-refresh', row.environment_id, 'upstream_unavailable');
      return { ok: false, error: 'upstream_unavailable' };
    }
    // Encrypt before the re-read, so no await separates the check below from the UPDATE.
    const fresh = 'error' in answer
      ? null
      : {
        accessCt: await encryptToken(linear.keys, answer.accessToken, aad(row.workspace_id, 'access'), this.deps.randomBytes),
        refreshCt: await encryptToken(linear.keys, answer.refreshToken, aad(row.workspace_id, 'refresh'), this.deps.randomBytes),
      };
    const current = this.row();
    if (current === null) return { ok: false, error: 'unknown_install' };
    if (current.refresh_ct !== refreshCt) {
      // Reinstalled while the refresh was in flight: the new install's tokens win. Never re-enter
      // refreshOnce() here, because this promise is still the one in flight.
      if (current.status !== 'active' || current.access_ct === null || current.access_expires_at === null) {
        return { ok: false, error: 'reconnect_required' };
      }
      const access = await decryptToken(linear.keys, current.access_ct, aad(current.workspace_id, 'access'));
      return { ok: true, accessToken: access.plaintext, expiresAt: current.access_expires_at, appUserId: current.app_user_id };
    }
    if ('error' in answer || fresh === null) {
      await this.markReconnect(current);
      return { ok: false, error: 'invalid_grant' };
    }
    const now = this.deps.now();
    const expiresAt = now + answer.expiresIn * 1000;
    this.ctx.storage.sql.exec(
      'UPDATE install SET access_ct = ?, access_expires_at = ?, refresh_ct = ?, updated_at = ? WHERE id = 1 AND refresh_ct = ?',
      fresh.accessCt,
      expiresAt,
      fresh.refreshCt,
      now,
      refreshCt,
    );
    logFrame('install-refresh', current.environment_id, 'refreshed');
    return { ok: true, accessToken: answer.accessToken, expiresAt, appUserId: current.app_user_id };
  }

  /** D-6140-15: keep the record and allowlist, wipe the tokens, tell the account's machines. */
  private async markReconnect(row: InstallRow): Promise<void> {
    this.ctx.storage.sql.exec(
      `UPDATE install SET status = 'reconnect', access_ct = NULL, access_expires_at = NULL, refresh_ct = NULL, updated_at = ? WHERE id = 1`,
      this.deps.now(),
    );
    logFrame('install-refresh', row.environment_id, 'reconnect');
    try {
      await this.callAccount(row.account_do_id, INTERNAL.integrationNotify, {});
    } catch {
      logFrame('install-refresh', row.environment_id, 'notify_failed');
    }
  }

  private async install(linear: Linear, body: Record<string, unknown>): Promise<Response> {
    const accountDoId = field(body, 'accountDoId', ACCOUNT_DO_ID_RE);
    const environmentId = field(body, 'environmentId', ID_RE);
    const workspaceId = field(body, 'workspaceId', ID_RE);
    const workspaceName = name(body['workspaceName']);
    const appUserId = field(body, 'appUserId', ID_RE);
    const installer = user(body['installer']);
    const accessToken = secret(body['accessToken']);
    const refreshToken = secret(body['refreshToken']);
    const expiresIn = body['expiresIn'];
    if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) throw new BadRequest();

    const previous = this.row();
    if (previous !== null && previous.account_do_id !== accountDoId) {
      // D-6140-13: another overdeck.ai account replaces the install; the allowlist resets.
      await this.callAccount(previous.account_do_id, INTERNAL.integrationRemoved, { provider: PROVIDER, workspaceId: previous.workspace_id });
      this.ctx.storage.sql.exec('DELETE FROM allowlist');
    }
    const now = this.deps.now();
    const accessCt = await encryptToken(linear.keys, accessToken, aad(workspaceId, 'access'), this.deps.randomBytes);
    const refreshCt = await encryptToken(linear.keys, refreshToken, aad(workspaceId, 'refresh'), this.deps.randomBytes);
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO install (id, provider, workspace_id, workspace_name, account_do_id, environment_id, app_user_id,
         installer_id, installer_name, status, access_ct, access_expires_at, refresh_ct, installed_at, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
      PROVIDER, workspaceId, workspaceName, accountDoId, environmentId, appUserId,
      installer.id, installer.name, accessCt, now + expiresIn * 1000, refreshCt, now, now,
    );
    // The installer is always allowed (D-6140-12), so it never also sits in the allowlist.
    this.ctx.storage.sql.exec('DELETE FROM allowlist WHERE user_id = ?', installer.id);
    await this.callAccount(accountDoId, INTERNAL.integrationInstalled, {
      provider: PROVIDER, workspaceId, workspaceName, environmentId, installedAt: now,
    });
    logFrame('install', environmentId, previous === null ? 'installed' : 'reinstalled');
    return json({ ok: true });
  }

  private async token(linear: Linear, caller: string | null, body: Record<string, unknown>): Promise<Response> {
    const environmentId = field(body, 'environmentId', ID_RE);
    const forceRefresh = body['forceRefresh'] === true;
    const row = this.owned(caller);
    if (row === null) return json({ error: 'unknown_install' }, 404);
    if (row.environment_id !== environmentId) return json({ error: 'not_target_machine' }, 403);
    const result = await this.currentToken(linear, forceRefresh);
    // The install may have been replaced or moved while a refresh was in flight: check again.
    const after = this.owned(caller);
    if (after === null) return json({ error: 'unknown_install' }, 404);
    if (after.environment_id !== environmentId) return json({ error: 'not_target_machine' }, 403);
    if (result.ok) return json({ accessToken: result.accessToken, expiresAt: result.expiresAt, appUserId: result.appUserId });
    const status = result.error === 'unknown_install' ? 404 : result.error === 'reconnect_required' ? 409 : 502;
    return json({ error: result.error }, status);
  }

  private status(caller: string | null): Response {
    const row = this.owned(caller);
    return row === null ? json({ error: 'unknown_install' }, 404) : json(this.view(row));
  }

  private allowlist(caller: string | null, body: Record<string, unknown>): Response {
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

  private async uninstall(linear: Linear, caller: string | null, body: Record<string, unknown>): Promise<Response> {
    const environmentId = body['environmentId'];
    if (environmentId !== null && (typeof environmentId !== 'string' || !ID_RE.test(environmentId))) throw new BadRequest();
    const revoke = body['revoke'] === true;
    const row = this.owned(caller);
    if (row === null) return json({ error: 'unknown_install' }, 404);
    if (environmentId !== null && row.environment_id !== environmentId) return json({ ok: true, removed: false });
    if (revoke) {
      for (const [ct, kind] of [[row.refresh_ct, 'refresh'], [row.access_ct, 'access']] as const) {
        if (ct === null) continue;
        try {
          await revokeToken(linear.api, (await decryptToken(linear.keys, ct, aad(row.workspace_id, kind))).plaintext);
        } catch {
          // An unreadable token cannot be revoked; it is deleted below either way.
        }
      }
    }
    this.wipe();
    logFrame('install-uninstall', row.environment_id, revoke ? 'revoked' : 'removed');
    return json({ ok: true, removed: true });
  }

  /**
   * `OAuthApp revoked` (D-6140-20): the payload names only the client and the organization, so the
   * stored app token is probed first; the install is deleted only when a forced refresh is refused.
   * The webhook must answer before any Linear request (NFR-2, D-6140-5), so this answers `checking`
   * at once and probes inside `ctx.waitUntil`.
   */
  private revoked(linear: Linear, body: Record<string, unknown>): Response {
    if (body['oauthClientId'] !== linear.config.clientId) return json({ outcome: 'ignored' });
    const row = this.row();
    if (row === null) return json({ outcome: 'not_installed' });
    if (row.status !== 'active' || row.access_ct === null) return json({ outcome: 'reconnect' });
    this.ctx.waitUntil(this.confirmRevoked(linear, row));
    return json({ outcome: 'checking' });
  }

  private async confirmRevoked(linear: Linear, row: InstallRow): Promise<void> {
    const outcome = await this.probeRevoked(linear, row).catch(() => 'error');
    logFrame('install-revoked', row.environment_id, outcome);
  }

  /** The D-6140-20 probe; answers the outcome it reached. */
  private async probeRevoked(linear: Linear, row: InstallRow): Promise<string> {
    if (row.access_ct === null) return 'reconnect';
    const access = await decryptToken(linear.keys, row.access_ct, aad(row.workspace_id, 'access'));
    try {
      await graphql(linear.api, access.plaintext, 'query { viewer { id } }');
      return 'alive';
    } catch (err) {
      if (!(err instanceof LinearUnauthorized)) return 'probe_failed';
    }
    const refreshed = await this.refreshOnce(linear);
    if (refreshed.ok) return 'alive';
    if (refreshed.error !== 'invalid_grant') return refreshed.error;
    // The refusal marked the install `reconnect`; delete it only if nothing replaced it meanwhile.
    const current = this.row();
    if (current === null || current.account_do_id !== row.account_do_id || current.status !== 'reconnect') return 'changed';
    this.wipe();
    try {
      await this.callAccount(row.account_do_id, INTERNAL.integrationRemoved, { provider: PROVIDER, workspaceId: row.workspace_id });
    } catch {
      logFrame('install-revoked', row.environment_id, 'remove_failed');
    }
    return 'deleted';
  }

  /** One verified Linear AgentSessionEvent (section 8 `/event`, WI-6 steps 1-5). */
  private async event(linear: Linear, request: Record<string, unknown>): Promise<Response> {
    const kind = request['kind'];
    const text = request['body'];
    if ((kind !== 'created' && kind !== 'prompted') || typeof text !== 'string') throw new BadRequest();
    const payload = parseJsonObject(text);
    const session = payload['agentSession'];
    if (!isObject(session)) throw new BadRequest();
    const sessionId = field(session, 'id', ID_RE);
    const activity = payload['agentActivity'];
    let key: string;
    let actor: unknown;
    if (kind === 'created') {
      key = `created:${sessionId}`;
      actor = session['creatorId'];
    } else {
      if (!isObject(activity)) throw new BadRequest();
      key = `prompted:${field(activity, 'id', ID_RE)}`;
      actor = activity['userId'];
    }

    // Step 1: the install.
    const row = this.row();
    if (row === null || row.status !== 'active' || payload['organizationId'] !== row.workspace_id) return json({ outcome: 'not_installed' });

    // Step 2: dedupe.
    const now = this.deps.now();
    this.ctx.storage.sql.exec('DELETE FROM seen_deliveries WHERE at <= ?', now - INTEGRATION_HOLD_MS);
    const seen = this.ctx.storage.sql.exec<{ key: string }>('SELECT key FROM seen_deliveries WHERE key = ?', key).toArray().length > 0;
    if (seen || this.inFlight.has(key)) return json({ outcome: 'duplicate' });
    this.inFlight.add(key);
    try {
      // Step 3: authorize the actor (D-6140-4, D-6140-12).
      if (typeof actor !== 'string' || !this.allowed(row, actor)) {
        this.recordSeen(key, now);
        this.postStatus(linear, row, sessionId, { type: 'response', body: STATUS_TEXT.refused(row.installer_name) });
        logFrame('linear-event', row.environment_id, 'refused');
        return json({ outcome: 'refused' });
      }

      // Step 4: forward to the account DO, which seals it to the target machine.
      const envelope: IntegrationEventEnvelope = {
        v: 1,
        eventId: crypto.randomUUID(),
        provider: PROVIDER,
        workspaceId: row.workspace_id,
        receivedAt: now,
        kind,
        sessionId,
        actorId: actor,
        body: text,
      };
      let res: Response;
      try {
        res = await this.callAccountRaw(row.account_do_id, INTERNAL.integrationEvent, {
          provider: PROVIDER,
          workspaceId: row.workspace_id,
          environmentId: row.environment_id,
          sessionId,
          kind,
          plaintextB64: bytesToBase64(new TextEncoder().encode(JSON.stringify(envelope))),
        });
      } catch {
        logFrame('linear-event', row.environment_id, 'forward_failed');
        return json({ error: 'forward_failed' }, 500);
      }
      const answer = await readAnswer(res);
      const label = typeof answer['label'] === 'string' && answer['label'] !== '' ? answer['label'] : FALLBACK_LABEL;
      if (res.status === 404) {
        this.recordSeen(key, now);
        this.postStatus(linear, row, sessionId, { type: 'error', body: STATUS_TEXT.unknownMachine });
        logFrame('linear-event', row.environment_id, 'no_machine');
        return json({ outcome: 'no_machine' });
      }
      if (res.status === 429) {
        this.recordSeen(key, now);
        this.postStatus(linear, row, sessionId, { type: 'error', body: STATUS_TEXT.full(label) });
        logFrame('linear-event', row.environment_id, 'full');
        return json({ outcome: 'full' });
      }
      if (res.status !== 200 || typeof answer['delivered'] !== 'boolean') {
        logFrame('linear-event', row.environment_id, 'forward_failed');
        return json({ error: 'forward_failed' }, 500);
      }

      // Step 5: forwarded; the status reply follows the answer.
      const delivered = answer['delivered'];
      this.recordSeen(key, now);
      if (kind === 'created') {
        this.postStatus(linear, row, sessionId, { type: 'thought', body: delivered ? STATUS_TEXT.sent(label) : STATUS_TEXT.queuedCreated(label) });
      } else if (!delivered) {
        this.postStatus(linear, row, sessionId, { type: 'thought', body: STATUS_TEXT.queuedPrompted(label) });
      }
      const outcome = delivered ? 'forwarded' : 'held';
      logFrame('linear-event', row.environment_id, outcome);
      return json({ outcome });
    } finally {
      this.inFlight.delete(key);
    }
  }

  /** D-6140-9: a held `created` event expired, so tell the session nothing ran. */
  private expired(linear: Linear, body: Record<string, unknown>): Response {
    const sessionId = field(body, 'sessionId', ID_RE);
    const label = name(body['label']);
    const row = this.row();
    if (row === null || row.status !== 'active') return json({ outcome: 'not_installed' });
    this.postStatus(linear, row, sessionId, { type: 'error', body: STATUS_TEXT.expired(label) });
    return json({ outcome: 'posted' });
  }

  private allowed(row: InstallRow, actor: string): boolean {
    if (actor === row.installer_id) return true;
    return this.ctx.storage.sql.exec<{ user_id: string }>('SELECT user_id FROM allowlist WHERE user_id = ?', actor).toArray().length > 0;
  }

  private recordSeen(key: string, now: number): void {
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO seen_deliveries (key, at) VALUES (?, ?)', key, now);
  }

  /** Posts one status activity after the answer (D-6140-5); a failure is logged and never retried. */
  private postStatus(linear: Linear, row: InstallRow, sessionId: string, content: LinearActivityContent): void {
    this.ctx.waitUntil(this.post(linear, row.environment_id, sessionId, content));
  }

  private async post(linear: Linear, environmentId: string, sessionId: string, content: LinearActivityContent): Promise<void> {
    try {
      let token = await this.currentToken(linear, false);
      for (let attempt = 0; ; attempt++) {
        if (!token.ok) {
          logFrame('linear-activity', environmentId, `failed_${token.error}`);
          return;
        }
        try {
          await createActivity(linear.api, token.accessToken, sessionId, content);
          return;
        } catch (err) {
          if (!(err instanceof LinearUnauthorized) || attempt > 0) throw err;
        }
        token = await this.currentToken(linear, true);
      }
    } catch (err) {
      const reason = err instanceof LinearUnauthorized ? 'unauthorized'
        : err instanceof LinearUnavailable ? 'unavailable'
          : err instanceof LinearGraphqlError ? 'graphql' : 'error';
      logFrame('linear-activity', environmentId, `failed_${reason}`);
    }
  }

  private view(row: InstallRow): IntegrationInstallView {
    return {
      provider: PROVIDER,
      workspaceId: row.workspace_id,
      workspaceName: row.workspace_name,
      environmentId: row.environment_id,
      status: row.status === 'active' ? 'active' : 'reconnect',
      installedAt: row.installed_at,
      installer: { id: row.installer_id, name: row.installer_name },
      allowlist: this.allowlistRows(),
    };
  }

  private allowlistRows(): IntegrationUser[] {
    return this.ctx.storage.sql
      .exec<{ user_id: string; name: string }>('SELECT user_id, name FROM allowlist ORDER BY added_at, user_id')
      .toArray()
      .map((r) => ({ id: r.user_id, name: r.name }));
  }

  private row(): InstallRow | null {
    return this.ctx.storage.sql.exec<InstallRow>('SELECT * FROM install WHERE id = 1').toArray()[0] ?? null;
  }

  /** The install, only when `caller` is the owning account DO. */
  private owned(caller: string | null): InstallRow | null {
    const row = this.row();
    return row !== null && caller !== null && row.account_do_id === caller ? row : null;
  }

  private wipe(): void {
    for (const table of ['install', 'allowlist', 'seen_deliveries']) this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
  }

  private async reEncryptAccess(linear: Linear, row: InstallRow, plaintext: string): Promise<void> {
    const ct = await encryptToken(linear.keys, plaintext, aad(row.workspace_id, 'access'), this.deps.randomBytes);
    this.ctx.storage.sql.exec('UPDATE install SET access_ct = ? WHERE id = 1 AND access_ct = ?', ct, row.access_ct);
  }

  private async callAccount(accountDoId: string, path: string, body: unknown): Promise<void> {
    const res = await this.callAccountRaw(accountDoId, path, body);
    await res.body?.cancel();
    if (!res.ok) throw new Error(`account DO ${path} answered ${res.status}`);
  }

  private callAccountRaw(accountDoId: string, path: string, body: unknown): Promise<Response> {
    const stub = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromString(accountDoId));
    return stub.fetch('https://directory' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  private linear(): Linear | null {
    const config = parseLinearConfig(this.env);
    if (config === null) return null;
    const keys = parseTokenKeys(config.tokenKeysRaw);
    return keys === null ? null : { config, keys, api: { fetch: this.deps.fetch, config } };
  }
}

function aad(workspaceId: string, kind: 'access' | 'refresh'): string {
  return `${PROVIDER}:${workspaceId}:${kind}`;
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new BadRequest();
  }
  if (!isObject(body)) throw new BadRequest();
  return body;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonObject(text: string): Record<string, unknown> {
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
async function readAnswer(res: Response): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await res.json();
    return isObject(value) ? value : {};
  } catch {
    return {};
  }
}

function field(body: Record<string, unknown>, key: string, re: RegExp): string {
  const value = body[key];
  if (typeof value !== 'string' || !re.test(value)) throw new BadRequest();
  return value;
}

function name(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128 || CONTROL_RE.test(value)) throw new BadRequest();
  return value;
}

function user(value: unknown): IntegrationUser {
  if (typeof value !== 'object' || value === null) throw new BadRequest();
  const record = value as Record<string, unknown>;
  return { id: field(record, 'id', ID_RE), name: name(record['name']) };
}

function secret(value: unknown): string {
  if (typeof value !== 'string' || value === '' || value.length > 4096) throw new BadRequest();
  return value;
}
