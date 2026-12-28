/**
 * The two Google Chat hosts of the IntegrationInstall Durable Object (PAN-7672 WI-4). Web APIs only;
 * index.ts wraps them in the `cloudflare:workers` class and picks them by `X-Connect-Provider`.
 *
 * `GoogleChatInstallHost` is one **connection**: one person's Google account linked to one machine of
 * one overdeck.ai account, named `google-chat:<person id>`. It holds no Google token, so `/token` is
 * unknown here. `/event` takes a body the route has already rebuilt without Google's tokens (D-6),
 * and answers what happened; the route turns that into the text Google shows. Only the connected
 * person and the allowlist get through, and a refusal records nothing.
 *
 * `GoogleChatRouteHost` is one **route**: which connection a space belongs to (`space-<id>`), or whose
 * connection last took a message of a person without one (`user-<id>`), named
 * `google-chat-route:<route>`. A route is a hint and never a permission: the connection decides (D-7).
 *
 * The connection writes both kinds of route itself and notes each name in `chat_routes` first, so
 * that the end of a connection can clear every route that still names it (FR-7).
 *
 * Logs carry outcome codes only.
 */
import type { DelegationEnvelopeV2 } from '../../../../packages/contracts/src/factory-bridge.ts';
import { decodeDelegation } from '../../../../packages/contracts/src/factory-bridge.ts';
import type { GoogleChatInbound } from '../../../../packages/contracts/src/google-chat.ts';
import { googleChatThreadKey, readGoogleChatEvent } from '../../../../packages/contracts/src/google-chat.ts';
import type { Deps, Env } from '../env.ts';
import { HDR_ACCOUNT_DO, HDR_PROVIDER, INSTALL_PATHS, INTERNAL, parseGoogleChatConfig } from '../env.ts';
import { json } from '../http.ts';
import { bytesToBase64 } from '../inbox.ts';
import { logFrame } from '../log.ts';
import type { InstallRow } from './install-base.ts';
import { ACCOUNT_DO_ID_RE, BadRequest, field, ID_RE, InstallHostBase, name, parseJsonObject, readAnswer, readBody, user } from './install-base.ts';

const PROVIDER = 'google-chat';
/** The `X-Connect-Provider` of a route object. */
export const GOOGLE_CHAT_ROUTE = 'google-chat-route';
/** Paths only the Google Chat objects have; the rest are INSTALL_PATHS. */
export const GOOGLE_CHAT_OBJECT_PATHS = { routeGone: '/route-gone', get: '/route-get', set: '/route-set', clear: '/route-clear' } as const;

/** Google's app has one identity everywhere, so the install's `app_user_id` says nothing. */
const APP_USER_ID = 'app';
const PERSON_RE = /^\d{1,64}$/;
const ROUTE_RE = /^(?:space|user)-[0-9A-Za-z_-]{1,64}$/;
/** How many routes the end of a connection clears at a time. */
const CLEAR_BATCH = 50;

export type GoogleChatRouteName = `space-${string}` | `user-${string}`;
/** `/event`'s answer; `label` and `installerName` are present for the outcomes whose text needs them. */
export type GoogleChatOutcome = 'not_installed' | 'refused' | 'duplicate' | 'forwarded' | 'held' | 'full' | 'no_machine';

/** POSTs to a connection's object. */
export function callConnection(env: Env, person: string, path: string, body: unknown): Promise<Response> {
  return callObject(env, PROVIDER, person, path, body);
}

/** POSTs to a route's object. */
export function callRoute(env: Env, route: GoogleChatRouteName, path: string, body: unknown): Promise<Response> {
  return callObject(env, GOOGLE_CHAT_ROUTE, route, path, body);
}

function callObject(env: Env, provider: string, id: string, path: string, body: unknown): Promise<Response> {
  return env.INSTALLS.get(env.INSTALLS.idFromName(`${provider}:${id}`)).fetch('https://install' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [HDR_PROVIDER]: provider },
    body: JSON.stringify(body),
  });
}

export class GoogleChatInstallHost extends InstallHostBase {
  protected readonly provider = PROVIDER;

  constructor(ctx: DurableObjectState, env: Env, deps: Deps) {
    super(ctx, env, deps);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS chat_routes (name TEXT PRIMARY KEY)');
  }

  async fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (req.method !== 'POST') return json({ error: 'not_found' }, 404);
    const caller = req.headers.get(HDR_ACCOUNT_DO);
    try {
      // Without the app's secrets a connection cannot work, but it can still be removed.
      if (pathname === INSTALL_PATHS.uninstall) return await this.uninstall(caller, await readBody(req));
      if (parseGoogleChatConfig(this.env) === null) return json({ error: 'integration_not_configured' }, 503);
      switch (pathname) {
        case INSTALL_PATHS.install: return await this.install(await readBody(req));
        case INSTALL_PATHS.event: return await this.event(await readBody(req));
        case INSTALL_PATHS.status: return this.status(caller);
        case INSTALL_PATHS.allowlist: return this.allowlist(caller, await readBody(req));
        // PAN-7717 posts the 24-hour notice.
        case INSTALL_PATHS.expired: return json({ outcome: 'not_posted' });
        case GOOGLE_CHAT_OBJECT_PATHS.routeGone: return this.routeGone(await readBody(req));
        // `/token` too: no machine ever gets a token for Google Chat (D-5).
        default: return json({ error: 'not_found' }, 404);
      }
    } catch (err) {
      if (err instanceof BadRequest) return json({ error: 'bad_request' }, 400);
      logFrame(`google-chat-install${pathname}`, null, 'internal_error');
      return json({ error: 'internal_error' }, 500);
    }
  }

  protected override wipe(): void {
    super.wipe();
    this.ctx.storage.sql.exec('DELETE FROM chat_routes');
  }

  private async install(body: Record<string, unknown>): Promise<Response> {
    const accountDoId = field(body, 'accountDoId', ACCOUNT_DO_ID_RE);
    const environmentId = field(body, 'environmentId', ID_RE);
    const workspaceId = field(body, 'workspaceId', PERSON_RE);
    const workspaceName = name(body['workspaceName']);
    const installer = user(body['installer']);

    const previous = this.row();
    if (previous !== null && previous.account_do_id !== accountDoId) {
      // Another overdeck.ai account takes this Google account over: nobody it had allowed stays allowed.
      await this.callAccount(previous.account_do_id, INTERNAL.integrationRemoved, { provider: PROVIDER, workspaceId: previous.workspace_id });
      this.ctx.storage.sql.exec('DELETE FROM allowlist');
    }
    const now = this.deps.now();
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO install (id, provider, workspace_id, workspace_name, account_do_id, environment_id, app_user_id,
         installer_id, installer_name, status, access_ct, access_expires_at, refresh_ct, installed_at, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, NULL, ?, ?)`,
      PROVIDER, workspaceId, workspaceName, accountDoId, environmentId, APP_USER_ID, installer.id, installer.name, now, now,
    );
    this.ctx.storage.sql.exec('DELETE FROM allowlist WHERE user_id = ?', installer.id);
    try {
      await this.callAccount(accountDoId, INTERNAL.integrationInstalled, { provider: PROVIDER, workspaceId, workspaceName, environmentId, installedAt: now });
    } catch (err) {
      // The page will say that nothing was connected, and an account that does not list this connection could never remove it.
      if (previous?.account_do_id !== accountDoId) this.wipe();
      throw err;
    }
    logFrame('google-chat-install', environmentId, previous === null ? 'installed' : 'reinstalled');
    return json({ ok: true });
  }

  /**
   * One verified event. It is read here again, with the reader the machine uses, so the person
   * authorized here is the person in the sealed body.
   */
  private async event(request: Record<string, unknown>): Promise<Response> {
    const text = request['body'];
    if (typeof text !== 'string') throw new BadRequest();
    const event = readGoogleChatEvent(parseJsonObject(text));
    if (event === null) throw new BadRequest();

    const row = this.row();
    if (row === null || row.status !== 'active') return json({ outcome: 'not_installed' });
    const answer = (outcome: GoogleChatOutcome, label?: unknown): Response => {
      logFrame('google-chat-event', row.environment_id, outcome);
      return json({ outcome, installerName: row.installer_name, ...(typeof label === 'string' ? { label } : {}) });
    };
    if (!this.allowed(row, event.actorId)) return answer('refused');

    const now = this.deps.now();
    const key = event.eventId;
    if (this.seenBefore(key, now) || this.inFlight.has(key)) return answer('duplicate');
    this.inFlight.add(key);
    try {
      const envelope: DelegationEnvelopeV2 = {
        v: 2, eventId: crypto.randomUUID(), provider: PROVIDER, installationId: row.workspace_id, receivedAt: now, actorId: event.actorId, body: text,
      };
      // What the machine will decode decides the kind, so the two cannot disagree.
      const decoded = decodeDelegation(envelope, { provider: PROVIDER, installationId: row.workspace_id });
      if (!decoded.ok) throw new BadRequest();
      let res: Response;
      try {
        res = await this.callAccountRaw(row.account_do_id, INTERNAL.integrationEvent, {
          provider: PROVIDER,
          workspaceId: row.workspace_id,
          environmentId: row.environment_id,
          sessionId: googleChatThreadKey(event.space, event.thread),
          kind: decoded.command.action === 'start' ? 'created' : 'prompted',
          plaintextB64: bytesToBase64(new TextEncoder().encode(JSON.stringify(envelope))),
        });
      } catch {
        return this.forwardFailed(row);
      }
      const { label, delivered } = await readAnswer(res);
      if (res.status !== 404 && res.status !== 429 && (res.status !== 200 || typeof delivered !== 'boolean')) return this.forwardFailed(row);
      this.recordSeen(key, now);
      if (res.status === 404) return answer('no_machine');
      if (res.status === 429) return answer('full', label);
      await this.writeRoute(row, event);
      return answer(delivered ? 'forwarded' : 'held', label);
    } finally {
      this.inFlight.delete(key);
    }
  }

  /** Nothing is recorded, so Google's repeat is sent again. */
  private forwardFailed(row: InstallRow): Response {
    logFrame('google-chat-event', row.environment_id, 'forward_failed');
    return json({ error: 'forward_failed' }, 500);
  }

  /**
   * After a message in a space: the connected person's own claims the space unless somebody already
   * has it (D-8); a colleague's makes this connection the one their direct messages go to (D-7). The
   * message is already on its way, so a failure is logged and changes nothing.
   */
  private async writeRoute(row: InstallRow, event: GoogleChatInbound): Promise<void> {
    // The connection may have ended while the message was forwarded.
    if (event.source !== 'mention' || this.row() === null) return;
    const own = event.actorId === row.installer_id;
    const route: GoogleChatRouteName = own ? `space-${event.space}` : `user-${event.actorId}`;
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO chat_routes (name) VALUES (?)', route);
    if (!(await this.tellRoute(route, GOOGLE_CHAT_OBJECT_PATHS.set, { install: row.workspace_id, replace: !own }))) {
      logFrame('google-chat-route', row.environment_id, 'set_failed');
    }
  }

  private async uninstall(caller: string | null, body: Record<string, unknown>): Promise<Response> {
    const environmentId = body['environmentId'];
    if (environmentId !== null && (typeof environmentId !== 'string' || !ID_RE.test(environmentId))) throw new BadRequest();
    const row = this.owned(caller);
    if (row === null) return json({ error: 'unknown_install' }, 404);
    if (environmentId !== null && row.environment_id !== environmentId) return json({ ok: true, removed: false });
    await this.clearRoutes(row);
    // The person may have connected again while the routes were cleared: keep that connection.
    if (this.owned(caller)?.installed_at === row.installed_at) this.wipe();
    logFrame('google-chat-uninstall', row.environment_id, 'removed');
    return json({ ok: true, removed: true });
  }

  /** Clears every noted route that still names this connection. One that fails now is cleared by the event route when it is next used. */
  private async clearRoutes(row: InstallRow): Promise<void> {
    const sql = this.ctx.storage.sql;
    for (;;) {
      const names = sql.exec<{ name: GoogleChatRouteName }>('SELECT name FROM chat_routes LIMIT ?', CLEAR_BATCH).toArray().map((r) => r.name);
      if (names.length === 0) return;
      const cleared = await Promise.all(names.map((route) => this.tellRoute(route, GOOGLE_CHAT_OBJECT_PATHS.clear, { install: row.workspace_id })));
      if (cleared.includes(false)) logFrame('google-chat-route', row.environment_id, 'clear_failed');
      for (const route of names) sql.exec('DELETE FROM chat_routes WHERE name = ?', route);
    }
  }

  /** One route call; false when it failed. */
  private async tellRoute(route: GoogleChatRouteName, path: string, body: unknown): Promise<boolean> {
    try {
      const res = await callRoute(this.env, route, path, body);
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Overdeck left the space, so its route is already gone. */
  private routeGone(body: Record<string, unknown>): Response {
    this.ctx.storage.sql.exec('DELETE FROM chat_routes WHERE name = ?', field(body, 'name', ROUTE_RE));
    return json({ ok: true });
  }
}

/** One route: the connection a space, or a person without a connection, belongs to. */
export class GoogleChatRouteHost {
  constructor(private readonly ctx: DurableObjectState) {
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS chat_route (id INTEGER PRIMARY KEY CHECK (id = 1), install TEXT NOT NULL)');
  }

  async fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    const sql = this.ctx.storage.sql;
    try {
      const body = await readBody(req);
      switch (pathname) {
        case GOOGLE_CHAT_OBJECT_PATHS.get:
          return json({ install: sql.exec<{ install: string }>('SELECT install FROM chat_route WHERE id = 1').toArray()[0]?.install ?? null });
        case GOOGLE_CHAT_OBJECT_PATHS.set: {
          const verb = body['replace'] === true ? 'REPLACE' : 'IGNORE';
          sql.exec(`INSERT OR ${verb} INTO chat_route (id, install) VALUES (1, ?)`, field(body, 'install', PERSON_RE));
          return json({ ok: true });
        }
        case GOOGLE_CHAT_OBJECT_PATHS.clear:
          if (body['install'] === null) sql.exec('DELETE FROM chat_route');
          else sql.exec('DELETE FROM chat_route WHERE install = ?', field(body, 'install', PERSON_RE));
          return json({ ok: true });
        default:
          return json({ error: 'not_found' }, 404);
      }
    } catch (err) {
      if (err instanceof BadRequest) return json({ error: 'bad_request' }, 400);
      logFrame(`google-chat${pathname}`, null, 'internal_error');
      return json({ error: 'internal_error' }, 500);
    }
  }
}
