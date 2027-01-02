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
 * Connects and disconnects run one at a time. A connection ends in one place, `end`, on a disconnect, a
 * takeover and a connect that fails: it takes no new event, waits for every running one, clears the
 * routes and deletes its data. An event whose connection ended or was made again while it was
 * forwarded records no id and writes no route (PAN-7794).
 *
 * `GoogleChatRouteHost` is one **route**: which connection a space belongs to (`space-<id>`), or whose
 * connection last took a message of a person without one (`user-<id>`), named
 * `google-chat-route:<route>`. A route is a hint and never a permission: the connection decides (D-7).
 *
 * The connection writes both kinds of route itself and notes each name in `chat_routes` first, so
 * that the end of a connection can clear every route that still names it (FR-7).
 *
 * `/chat` makes one Google Chat call for the connection's target machine (PAN-7717). Google's app token
 * reaches the spaces of every customer, so every check runs here before any request to Google: the
 * machine, then the space, then the person who would read a private message. A space is on the list when
 * it sent this connection an event, or when it is the direct messages of a person who did. `/expired`
 * posts the 24-hour notice under the same rules for the space.
 *
 * A message's files stay with Google (PAN-7891). The sealed event carries a ticket for each instead of
 * Google's name, and the machine reads a file piece by piece with the call `file` (google-chat-files.ts).
 *
 * A file of an answer goes the other way with the call `upload` (PAN-8250). Google refuses the files of our app, so each
 * becomes an object of its own behind a link (PAN-8329, google-chat-shared-file.ts), and a post then names it by its
 * ticket. `chat_links` has the id of every such file, but never its key or name, so that the end of the connection
 * can delete them all.
 *
 * Logs carry outcome codes only.
 */
import type { IntegrationChatCall, IntegrationChatError, IntegrationChatResult, IntegrationChatSpace } from '../../../../packages/contracts/src/connect.ts';
import { INTEGRATION_CHAT_LIMITS } from '../../../../packages/contracts/src/connect.ts';
import type { DelegationEnvelopeV2 } from '../../../../packages/contracts/src/factory-bridge.ts';
import { decodeDelegation } from '../../../../packages/contracts/src/factory-bridge.ts';
import type { GoogleChatInbound } from '../../../../packages/contracts/src/google-chat.ts';
import { googleChatThreadKey, parseGoogleChatThreadKey, readGoogleChatEvent } from '../../../../packages/contracts/src/google-chat.ts';
import type { Deps, Env } from '../env.ts';
import { filesBaseUrl, HDR_ACCOUNT_DO, HDR_PROVIDER, INSTALL_PATHS, INTERNAL, parseConfig, parseGoogleChatConfig } from '../env.ts';
import { json } from '../http.ts';
import { bytesToBase64 } from '../inbox.ts';
import { logFrame } from '../log.ts';
import { base64UrlBytes } from '../push/jwt.ts';
import { plain } from './google-chat-api.ts';
import { chatCallOf } from './google-chat-call.ts';
import { openTicket, sealFiles, sealTicket } from './google-chat-files.ts';
import type { ChatFailure, ChatRest, PostContent } from './google-chat-rest.ts';
import { addReaction, deleteMessage, downloadPiece, findDirect, listPeople, postMessage, updateMessage } from './google-chat-rest.ts';
import { callSharedFile, SHARED_FILE_KEPT_MS, sharedFileUrl } from './google-chat-shared-file.ts';
import type { InstallRow } from './install-base.ts';
import { ACCOUNT_DO_ID_RE, BadRequest, field, ID_RE, InstallHostBase, name, parseJsonObject, readAnswer, readBody, user } from './install-base.ts';
import { cleanName } from './linear-routes.ts';

export const GOOGLE_CHAT_SCHEMA: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS chat_routes (name TEXT PRIMARY KEY)',
  'CREATE TABLE IF NOT EXISTS chat_spaces (space TEXT PRIMARY KEY, name TEXT, person TEXT, at INTEGER NOT NULL)',
  // Everybody who wrote or clicked while they were allowed (D-7).
  'CREATE TABLE IF NOT EXISTS chat_people (person TEXT PRIMARY KEY)',
  // The files sent to spaces, by the id of their object (PAN-8329).
  'CREATE TABLE IF NOT EXISTS chat_links (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)',
];
export const GOOGLE_CHAT_ROUTE_SCHEMA = 'CREATE TABLE IF NOT EXISTS chat_route (id INTEGER PRIMARY KEY CHECK (id = 1), install TEXT NOT NULL)';

const PROVIDER = 'google-chat';
/** The `X-Connect-Provider` of a route object. */
export const GOOGLE_CHAT_ROUTE = 'google-chat-route';
/** Paths only the Google Chat objects have; the rest are INSTALL_PATHS. */
export const GOOGLE_CHAT_OBJECT_PATHS = { routeGone: '/route-gone', get: '/route-get', set: '/route-set', clear: '/route-clear' } as const;

/** Google's app has one identity everywhere, so the install's `app_user_id` says nothing. */
const APP_USER_ID = 'app';
const PERSON_RE = /^\d{1,64}$/;
const ROUTE_RE = /^(?:space|user)-[0-9A-Za-z_-]{1,64}$/;
/** How many routes, and then files, the end of a connection clears at a time. */
const CLEAR_BATCH = 50;
/** The most spaces a `spaces` call answers. */
const SPACES_MAX = 500;
/** The most files of one connection at a time: a stolen machine key must not make overdeck.ai a file host (PAN-8329 D-10). */
const LINKS_MAX = 100;
/** What a machine over the limit is told to wait: INTEGRATION_LIMIT counts per minute. */
const LIMIT_RETRY_SECONDS = 60;
/** Google allows one write per second in a space, so a notice that meets a 429 waits this long and tries once more. */
const NOTICE_RETRY_MS = 1_000;
export const googleChatExpiredText = (label: unknown): string =>
  `${plain(label, 'The target machine')} did not reconnect within 24 hours, so nothing ran. Ask again once it is online.`;

interface SpaceRow extends Record<string, SqlStorageValue> {
  space: string;
  name: string | null;
  /** The person whose direct messages these are; null for every other space. */
  person: string | null;
  at: number;
}

/** What the ticket of a shared file holds. */
interface SharedFile {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly size: number;
}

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
  /** The events and calls being handled; the end of a connection waits for them. */
  private readonly running = new Set<Promise<unknown>>();
  /** True while the connection ends. In memory on purpose: after a crash it is still there and can be removed again. */
  private ending = false;

  constructor(ctx: DurableObjectState, env: Env, deps: Deps) {
    super(ctx, env, deps);
    for (const statement of GOOGLE_CHAT_SCHEMA) ctx.storage.sql.exec(statement);
  }

  async fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (req.method !== 'POST') return json({ error: 'not_found' }, 404);
    const caller = req.headers.get(HDR_ACCOUNT_DO);
    try {
      // Without the app's secrets a connection cannot work, but it can still be removed.
      if (pathname === INSTALL_PATHS.uninstall) {
        const body = await readBody(req);
        return await this.exclusive(() => this.uninstall(caller, body));
      }
      if (parseGoogleChatConfig(this.env) === null) return json({ error: 'integration_not_configured' }, 503);
      switch (pathname) {
        case INSTALL_PATHS.install: {
          const body = await readBody(req);
          return await this.exclusive(() => this.install(body));
        }
        case INSTALL_PATHS.event: return await this.track(this.event(await readBody(req)));
        case INSTALL_PATHS.status: return this.status(caller);
        case INSTALL_PATHS.allowlist: return this.allowlist(caller, await readBody(req));
        case INSTALL_PATHS.chat: return await this.track(this.chat(caller, await readBody(req)));
        case INSTALL_PATHS.expired: return await this.expired(caller, await readBody(req));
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
    for (const table of ['chat_routes', 'chat_spaces', 'chat_people', 'chat_links']) this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
  }

  private async track<T>(running: Promise<T>): Promise<T> {
    this.running.add(running);
    try {
      return await running;
    } finally {
      this.running.delete(running);
    }
  }

  /**
   * Ends the connection of `row` (PAN-7794 D-2). An event that was accepted can still be on its way to
   * the account object, so the end returns only after it. The same holds for a file that is being uploaded, or its
   * object would stay behind (PAN-8329). `beforeClear` can still stop the end: when
   * it throws, the connection goes on untouched.
   */
  private async end(row: InstallRow, beforeClear?: () => Promise<void>): Promise<void> {
    this.ending = true;
    try {
      await Promise.allSettled([...this.running]);
      await beforeClear?.();
      await this.clearRoutes(row);
      await this.clearLinks(row);
      this.wipe();
    } finally {
      this.ending = false;
    }
  }

  private async install(body: Record<string, unknown>): Promise<Response> {
    const accountDoId = field(body, 'accountDoId', ACCOUNT_DO_ID_RE);
    const environmentId = field(body, 'environmentId', ID_RE);
    const workspaceId = field(body, 'workspaceId', PERSON_RE);
    const workspaceName = name(body['workspaceName']);
    const installer = user(body['installer']);

    const previous = this.row();
    if (previous !== null && previous.account_do_id !== accountDoId) {
      // Another overdeck.ai account takes this Google account over: the first connection ends.
      await this.end(previous, () => this.callAccount(previous.account_do_id, INTERNAL.integrationRemoved, { provider: PROVIDER, workspaceId: previous.workspace_id }));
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
      // A mention can have claimed a space for it meanwhile.
      const added = this.row();
      if (previous?.account_do_id !== accountDoId && added !== null) await this.end(added);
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
    if (row === null || row.status !== 'active' || this.ending) return json({ outcome: 'not_installed' });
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
      const body = await sealFiles(this.env, this.deps, text, row.workspace_id);
      const envelope: DelegationEnvelopeV2 = {
        v: 2, eventId: crypto.randomUUID(), provider: PROVIDER, installationId: row.workspace_id, receivedAt: now, actorId: event.actorId, body,
      };
      // What the machine will decode decides the kind, so the two cannot disagree.
      const decoded = decodeDelegation(envelope, { provider: PROVIDER, installationId: row.workspace_id });
      if (!decoded.ok) throw new BadRequest();
      // Noted before the forward: the machine can answer before that call returns (PAN-7717 D-5).
      this.ctx.storage.sql.exec('INSERT OR IGNORE INTO chat_people (person) VALUES (?)', event.actorId);
      // A click does not say whether its space is a direct message, so it notes none.
      if (event.source !== 'action') this.noteSpace(event.space, cleanName(event.spaceName ?? '', '') || null, event.source === 'dm' ? event.actorId : null);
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
      // The connection may have ended, or been made again, while the message was forwarded. The answer still says
      // what happened: after `not_installed` the route asks the next connection, and the message would run twice.
      const current = !this.ending && this.owned(row.account_do_id)?.installed_at === row.installed_at;
      if (current) this.recordSeen(key, now);
      if (res.status === 404) return answer('no_machine');
      if (res.status === 429) return answer('full', label);
      if (current) await this.writeRoute(row, event);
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
    if (event.source !== 'mention') return;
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
    await this.end(row);
    logFrame('google-chat-uninstall', row.environment_id, 'removed');
    // The account object keeps an entry that is newer than the connection removed here (PAN-7794 D-6).
    return json({ ok: true, removed: true, installedAt: row.installed_at });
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

  /** Deletes every file that this connection sent. One that does not answer now ends by its own alarm. */
  private async clearLinks(row: InstallRow): Promise<void> {
    const sql = this.ctx.storage.sql;
    for (;;) {
      const ids = sql.exec<{ id: string }>('SELECT id FROM chat_links LIMIT ?', CLEAR_BATCH).toArray().map((r) => r.id);
      if (ids.length === 0) return;
      const cleared = await Promise.all(ids.map((id) => this.deleteLink(id)));
      if (cleared.includes(false)) logFrame('google-chat-shared-file', row.environment_id, 'clear_failed');
      for (const id of ids) sql.exec('DELETE FROM chat_links WHERE id = ?', id);
    }
  }

  /** False when the object did not answer. */
  private async deleteLink(id: string): Promise<boolean> {
    try {
      const res = await callSharedFile(this.env, this.env.INSTALLS.idFromString(id), 'delete');
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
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
    const route = field(body, 'name', ROUTE_RE);
    this.ctx.storage.sql.exec('DELETE FROM chat_routes WHERE name = ?', route);
    if (route.startsWith('space-')) this.ctx.storage.sql.exec('DELETE FROM chat_spaces WHERE space = ?', route.slice('space-'.length));
    return json({ ok: true });
  }

  /** A space this connection may post in. A name it already has stays when a later event brings none. */
  private noteSpace(space: string, spaceName: string | null, person: string | null): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO chat_spaces (space, name, person, at) VALUES (?, ?, ?, ?)
       ON CONFLICT(space) DO UPDATE SET name = COALESCE(excluded.name, name), person = excluded.person, at = excluded.at`,
      space, spaceName, person, this.deps.now(),
    );
  }

  /** What google-chat-rest.ts needs to call Google for `workspaceId`; null when the app is not configured. */
  private rest(workspaceId: string): ChatRest | null {
    const app = parseGoogleChatConfig(this.env);
    const worker = parseConfig(this.env);
    return app === null || !worker.ok ? null : { deps: this.deps, account: app.serviceAccount, publicBaseUrl: worker.config.publicBaseUrl, workspaceId };
  }

  /** One call of the target machine (PAN-7717 WI-4). */
  private async chat(caller: string | null, body: Record<string, unknown>): Promise<Response> {
    const environmentId = field(body, 'environmentId', ID_RE);
    const call = chatCallOf(body['call']);
    if (call === null) throw new BadRequest();
    const row = this.owned(caller);
    if (row === null) return json({ error: 'unknown_install' }, 404);
    if (row.environment_id !== environmentId) return json({ error: 'not_target_machine' }, 403);
    const result = await this.answerCall(row, call);
    logFrame(`google-chat-${call.op}`, environmentId, result === null ? 'upstream_unavailable' : result.ok ? 'ok' : result.error);
    return result === null ? json({ error: 'upstream_unavailable' }, 502) : json(result);
  }

  /** The checks in their order (D-1), then Google; null when Google, or our own project there, is in trouble. */
  private async answerCall(row: InstallRow, call: IntegrationChatCall): Promise<IntegrationChatResult | null> {
    if (call.op === 'spaces') return { ok: true, answer: { op: 'spaces', spaces: this.spaces() } };
    // Asked before the first await: the end waits for every call that was running when it began, and for no later one.
    if (call.op === 'upload' && this.ending) return refusal('refused');
    const space = call.op === 'direct' ? null : this.openSpace(row, call.space);
    if (typeof space === 'string') return refusal(space);
    const reader = call.op === 'post' ? call.viewer : call.op === 'direct' ? call.person : null;
    if (reader !== null && !this.allowed(row, reader)) return refusal('not_allowed');
    if (call.op === 'direct' && !this.known(row, call.person)) return refusal('not_allowed');
    // Every customer shares the quota of one Google app. Files and reactions count by themselves, or a few would use up the calls that posts need.
    const limiter = call.op === 'file' || call.op === 'upload' || call.op === 'react' ? `google-chat-${call.op}` : 'google-chat-call';
    if (this.env.INTEGRATION_LIMIT && !(await this.env.INTEGRATION_LIMIT.limit({ key: `${limiter}:${row.workspace_id}` })).success) {
      return refusal('try_later', LIMIT_RETRY_SECONDS);
    }
    const rest = this.rest(row.workspace_id);
    if (rest === null) return null;
    switch (call.op) {
      case 'post': {
        if (call.message.kind !== 'file') return this.post(rest, { ...call, message: call.message }, space);
        const files = filesBaseUrl(this.env);
        if (files === null) return null;
        const file = await this.sharedFile('google-chat-attachment', call.message.ticket, { workspaceId: row.workspace_id, space: call.space });
        // A link that has ended, or whose connection was made again meanwhile, helps nobody.
        if (file === null || !this.isKept(file.id)) return refusal('unknown_message');
        return this.post(rest, { ...call, message: { kind: 'link', name: file.name, size: file.size, url: sharedFileUrl(files, file.id, file.key) } }, space);
      }
      case 'upload': return this.upload(row, call);
      case 'update': {
        const res = await updateMessage(rest, call);
        // Google does not say whether an app may change a private message, so a 403 is about this one message
        // and the space stays on the list (PAN-7719 D-9). A post still finds out that Overdeck has left.
        return res.ok ? { ok: true, answer: { op: 'update' } } : this.refused(res, { missing: 'unknown_message' });
      }
      case 'react': {
        const res = await addReaction(rest, call);
        if (res.ok) return { ok: true, answer: { op: 'react' } };
        // A 403 or 404 is about reactions, so the space stays on the list, and the machine hears one fixed no.
        return res.reason === 'try_later' ? refusal('try_later', res.retryAfterSeconds) : refusal('refused');
      }
      case 'delete': {
        const res = await deleteMessage(rest, call);
        return res.ok ? { ok: true, answer: { op: 'delete' } } : this.refused(res, { missing: 'unknown_message' });
      }
      case 'people': {
        const res = await listPeople(rest, call.space, call.page);
        return res.ok ? { ok: true, answer: { op: 'people', people: res.people, nextPage: res.nextPage } } : this.refused(res, { gone: space, missing: space });
      }
      case 'direct': {
        const res = await findDirect(rest, call.person);
        if (!res.ok) return res.reason === 'missing' ? { ok: true, answer: { op: 'direct', space: null } } : this.refused(res, {});
        // The connection may have ended, or been made again, while Google answered.
        if (this.owned(row.account_do_id)?.installed_at === row.installed_at) this.noteSpace(res.space, null, call.person);
        return { ok: true, answer: { op: 'direct', space: res.space } };
      }
      case 'file': {
        const file = await openTicket(this.env, 'google-chat-file', call.ticket, { workspaceId: row.workspace_id, space: call.space });
        if (file === null) return refusal('unknown_message');
        const res = await downloadPiece(rest, file, call.offset);
        // A refusal is about this one file, so the space stays on the list.
        return res.ok ? { ok: true, answer: { op: 'file', size: res.size, data: bytesToBase64(res.bytes) } } : this.refused(res, { missing: 'unknown_message' });
      }
    }
  }

  /**
   * One piece of a file (PAN-8250), into the file's own object (PAN-8329). The first one also makes that object. Its id
   * and key travel as the ticket and are never stored together. Null when this Worker cannot share files, or the
   * object did not answer.
   */
  private async upload(row: InstallRow, call: Extract<IntegrationChatCall, { op: 'upload' }>): Promise<IntegrationChatResult | null> {
    const place = { workspaceId: row.workspace_id, space: call.space };
    if (filesBaseUrl(this.env) === null) return null;
    const file = call.ticket === null
      ? { id: this.env.INSTALLS.newUniqueId().toString(), key: base64UrlBytes(this.deps.randomBytes(32)), name: call.name, size: call.size }
      : await this.sharedFile('google-chat-upload', call.ticket, place);
    if (file === null) return refusal('unknown_message');
    if (file.size !== call.size || file.name !== call.name) return refusal('refused');

    const bytes = Uint8Array.from(atob(call.data), (char) => char.charCodeAt(0));
    const done = call.offset + bytes.length === call.size;
    // Before anything is stored: without a key there is no ticket, and nobody could send the rest or post the file.
    const ticket = await sealTicket(this.env, this.deps, done ? 'google-chat-attachment' : 'google-chat-upload', JSON.stringify(file), place);
    if (ticket === null) return null;
    if (call.ticket === null) {
      const failed = await this.openLink(file);
      if (failed !== 'open') return failed;
    }
    const stored = await this.tellFile(file, 'piece', bytes, `?n=${call.offset / INTEGRATION_CHAT_LIMITS.uploadPieceBytes}&last=${done ? 1 : 0}`);
    if (stored !== 'ok') return stored === 'refused' ? refusal('unknown_message') : null;
    return { ok: true, answer: { op: 'upload', ticket, done } };
  }

  /** Makes the object of a new file. Its row comes first, so there is no file that the end of the connection cannot find. */
  private async openLink(file: SharedFile): Promise<IntegrationChatResult | null | 'open'> {
    const sql = this.ctx.storage.sql;
    const now = this.deps.now();
    sql.exec('DELETE FROM chat_links WHERE expires_at <= ?', now);
    if (sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM chat_links').toArray()[0]!.count >= LINKS_MAX) return refusal('too_many_files');
    const expiresAt = now + SHARED_FILE_KEPT_MS;
    sql.exec('INSERT INTO chat_links (id, expires_at) VALUES (?, ?)', file.id, expiresAt);
    if ((await this.tellFile(file, 'open', JSON.stringify({ name: file.name, size: file.size, expiresAt }))) === 'ok') return 'open';
    // Only the answer can be lost, so the row stays until the object says that it holds nothing.
    if (await this.deleteLink(file.id)) sql.exec('DELETE FROM chat_links WHERE id = ?', file.id);
    return null;
  }

  private async tellFile(file: SharedFile, call: 'open' | 'piece', body: BodyInit, query = ''): Promise<'ok' | 'refused' | 'failed'> {
    try {
      const res = await callSharedFile(this.env, this.env.INSTALLS.idFromString(file.id), call, { key: file.key, query, body });
      await res.body?.cancel();
      return res.ok ? 'ok' : res.status < 500 ? 'refused' : 'failed';
    } catch {
      return 'failed';
    }
  }

  /** The file in a ticket of this Worker; null for any other ticket. */
  private async sharedFile(purpose: 'google-chat-upload' | 'google-chat-attachment', ticket: string, place: { workspaceId: string; space: string }): Promise<SharedFile | null> {
    const text = await openTicket(this.env, purpose, ticket, place);
    return text === null ? null : (parseJsonObject(text) as unknown as SharedFile);
  }

  /** Whether this connection still has the file. */
  private isKept(id: string): boolean {
    return this.ctx.storage.sql.exec<{ id: string }>('SELECT id FROM chat_links WHERE id = ? AND expires_at > ?', id, this.deps.now()).toArray().length > 0;
  }

  private async post(rest: ChatRest, call: Omit<Extract<IntegrationChatCall, { op: 'post' }>, 'message'> & { readonly message: PostContent }, space: SpaceRow | null): Promise<IntegrationChatResult | null> {
    const res = await postMessage(rest, call);
    if (res.ok) return { ok: true, answer: { op: 'post', thread: res.thread } };
    // With a reader, Google's refusal can be about that person and not about the space.
    return this.refused(res, call.viewer === null ? { gone: space, missing: space } : {});
  }

  /**
   * Nobody's machine took a first message within 24 hours: say so in its thread. The account object waits
   * for the answer, so the notices of one alarm go out one after the other.
   */
  private async expired(caller: string | null, body: Record<string, unknown>): Promise<Response> {
    const row = this.owned(caller);
    if (row === null) return json({ outcome: 'not_installed' });
    const where = typeof body['sessionId'] === 'string' ? parseGoogleChatThreadKey(body['sessionId']) : null;
    if (where === null) throw new BadRequest();
    const space = this.openSpace(row, where.space);
    const rest = this.rest(row.workspace_id);
    let result: IntegrationChatResult | null = null;
    if (typeof space !== 'string' && rest !== null) {
      const call = { op: 'post', postId: crypto.randomUUID(), ...where, viewer: null, message: { kind: 'text', text: googleChatExpiredText(body['label']) } } as const;
      result = await this.post(rest, call, space);
      if (result?.ok === false && result.error === 'try_later') {
        await new Promise((resolve) => setTimeout(resolve, NOTICE_RETRY_MS));
        result = await this.post(rest, call, space);
      }
    }
    const outcome = result?.ok === true ? 'posted' : 'not_posted';
    logFrame('google-chat-expired', row.environment_id, outcome);
    return json({ outcome });
  }

  /**
   * What a failure of Google means for the machine. `gone` and `missing` name the space that then leaves
   * the list, or the error to answer; without either, Google refused this one call.
   */
  private refused(failure: ChatFailure, on: { gone?: SpaceRow | null; missing?: SpaceRow | 'unknown_message' | null }): IntegrationChatResult | null {
    if (failure.reason === 'unavailable') return null;
    if (failure.reason === 'try_later') return refusal('try_later', failure.retryAfterSeconds);
    const meaning = failure.reason === 'refused' ? null : on[failure.reason];
    if (meaning == null) return refusal('refused');
    if (meaning === 'unknown_message') return refusal('unknown_message');
    // An event that arrived meanwhile says that Overdeck is in the space again.
    this.ctx.storage.sql.exec('DELETE FROM chat_spaces WHERE space = ? AND at = ?', meaning.space, meaning.at);
    return refusal('unknown_space');
  }

  /** The space when this connection may post in it now; a direct message only while its person is allowed (D-6). */
  private openSpace(row: InstallRow, space: string): SpaceRow | 'unknown_space' | 'not_allowed' {
    const noted = this.ctx.storage.sql.exec<SpaceRow>('SELECT * FROM chat_spaces WHERE space = ?', space).toArray()[0];
    if (noted === undefined) return 'unknown_space';
    return noted.person === null || this.allowed(row, noted.person) ? noted : 'not_allowed';
  }

  /** The connected person, or somebody who wrote to this connection: the allowlist alone could name a stranger (D-7). */
  private known(row: InstallRow, person: string): boolean {
    if (person === row.installer_id) return true;
    return this.ctx.storage.sql.exec<{ person: string }>('SELECT person FROM chat_people WHERE person = ?', person).toArray().length > 0;
  }

  /** The newest first. Google's own list would hold the spaces of every customer (D-4). */
  private spaces(): IntegrationChatSpace[] {
    return this.ctx.storage.sql
      .exec<SpaceRow>('SELECT * FROM chat_spaces ORDER BY at DESC, space LIMIT ?', SPACES_MAX)
      .toArray()
      .map((r) => ({ space: r.space, name: r.name, direct: r.person !== null }));
  }
}

function refusal(error: IntegrationChatError, retryAfterSeconds: number | null = null): IntegrationChatResult {
  return { ok: false, error, retryAfterSeconds };
}

/** One route: the connection a space, or a person without a connection, belongs to. */
export class GoogleChatRouteHost {
  constructor(private readonly ctx: DurableObjectState) {
    ctx.storage.sql.exec(GOOGLE_CHAT_ROUTE_SCHEMA);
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
