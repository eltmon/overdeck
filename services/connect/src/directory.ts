/**
 * Durable Object glue for one account's directory (PRD PAN-2356 WI-5).
 *
 * `DirectoryHost` owns the hibernating WebSockets and the SQLite tables; every decision is made by
 * the pure reducer in directory-state.ts. Per event: reduce → persist → register → send → close,
 * so a crash never announces a machine that storage lacks.
 *
 * Internal requests arrive only through the Durable Object stub — from routes.ts, or from the
 * account Worker's cross-script binding on the ACCOUNT_PATHS (PAN-4959) — so the identity header is
 * trusted here; the public `Authorization` header is never read.
 * This module uses Web APIs only; src/index.ts owns the `cloudflare:workers` import.
 */
import { CONNECT_CLOSE_CODES, INBOX_BODY_MAX_BYTES, isConnectPlan } from '../../../packages/contracts/src/connect.ts';
import type { DirectoryToClientFrame, DirectoryToMachineFrame } from '../../../packages/contracts/src/connect.ts';
import { ACCOUNT_PATHS, ACCOUNT_TABLES, accountView } from './account-view.ts';
import { reduceClient } from './client-state.ts';
import type { ClientEvent } from './client-state.ts';
import { reduceActivityOutcome } from './activity-state.ts';
import type { ActivityOutcomeEvent } from './activity-state.ts';
import { EMPTY_DIRECTORY, reduce } from './directory-state.ts';
import type { DirectoryEffect, DirectoryEvent, DirectoryState, ReduceContext, Target } from './directory-state.ts';
import {
  DELETE_CLIENT_ACTIVITY_ROWS_SQL,
  DELETE_CLIENT_HELD_PREFS_SQL,
  DELETE_HELD_PREFS_SQL,
  DELETE_MACHINE_ACTIVITY_REPORTS_SQL,
  DELETE_MACHINE_HELD_PREFS_SQL,
  loadDirectory,
  PUT_CLIENT_PUSH_SQL,
  PUT_CLIENT_SQL,
  PUT_HELD_PREFS_SQL,
  PUT_PREFS_WINDOW_SQL,
  PUT_PUSH_WINDOW_SQL,
  SCHEMA,
  writeActivityEffect,
} from './directory-store.ts';
import type { ConnectIdentity, Deps, Env } from './env.ts';
import { frameAllowed } from './frame-limit.ts';
import { nextRecheckAlarmAt, recheckDevice, recheckIntervalMs } from './device-recheck.ts';
import { releaseTurnMint, reserveTurnMint } from './turn-mints.ts';
import { InboxFailureWindow, inboxClientKey } from './inbox-failures.ts';
import {
  deliverIntegrationEvents,
  forgetIntegrationMachine,
  handleIntegrationInternal,
  handleIntegrationRequest,
  INTEGRATION_INTERNAL_PATHS,
  IntegrationAccountStore,
  integrationAlarm,
  uninstallAllIntegrations,
} from './integrations/account-store.ts';
import type { IntegrationHost } from './integrations/account-store.ts';
import { readCapped } from './inbox-intake.ts';
import { HDR_IDENTITY, HDR_INBOX_CLIENT_IP, HDR_INBOX_HEADERS, HDR_INBOX_SECRET_HASH, INTERNAL, parseConfig, parseTurnConfig } from './env.ts';
import { keyFingerprint } from './fingerprint.ts';
import { isWebSocketUpgrade, json } from './http.ts';
import { bytesToBase64, InboxStore, NOT_FOUND } from './inbox.ts';
import type { PendingEvent } from './inbox.ts';
import { logFrame } from './log.ts';
import { decodeFrame } from './protocol.ts';
import { reducePushOutcome } from './push-state.ts';
import type { PushOutcomeEvent } from './push-state.ts';
import { parsePushConfig } from './push/config.ts';
import { deliverActivity, deliverPush } from './push/deliver.ts';
import type { SocketRole } from './protocol.ts';
import { relayCapBytes } from './relay-meter.ts';
import { fetchIceServers } from './turn.ts';

/**
 * Every socket keeps this tag, phones included (PAN-4829 D-1): tags are fixed at accept time, before
 * the first hello says which role the socket has, and renaming the tag would orphan sockets that
 * hibernated before the client role shipped. The role lives in the attachment instead.
 */
export const MACHINE_TAG = 'machine';

/** PAN-8156 D-6: the socket's plan is out of date; clients reconnect after this standard code. */
const PLAN_CHANGED_CLOSE_CODE = 1012;

/**
 * Per-socket state that survives hibernation. `environmentId` is set by a valid `hello`, `clientId`
 * by a valid `hello-client` (PAN-4829). Attachments written before PAN-4829 have no `clientId` key.
 */
interface Attachment {
  identity: ConnectIdentity;
  environmentId: string | null;
  /** PAN-5701: last successful device check (ms). */
  verifiedAt?: number;
  /** PAN-5701: when the next device check is due (ms). */
  nextCheckAt?: number;
  clientId?: string | null;
}

/** A socket's role: client once `hello-client` bound it, machine once `hello` did, else none yet. */
export function roleOf(a: Attachment): SocketRole | null {
  if (a.clientId) return 'client';
  return a.environmentId ? 'machine' : null;
}

/** Trusted header from the Worker, still shape-checked so a bug there cannot corrupt the registry. */
function parseIdentity(raw: string | null): ConnectIdentity | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { userId, githubId, deviceId, environmentId, plan, maxDevices, tokenHash } = value as Record<string, unknown>;
  if (typeof userId !== 'string' || typeof deviceId !== 'string') return null;
  if (environmentId !== undefined && environmentId !== null && typeof environmentId !== 'string') return null;
  if (typeof githubId !== 'number' || !Number.isSafeInteger(githubId)) return null;
  if (!isConnectPlan(plan)) return null;
  if (maxDevices !== null && (typeof maxDevices !== 'number' || !Number.isSafeInteger(maxDevices) || maxDevices < 0)) return null;
  if (tokenHash !== undefined && typeof tokenHash !== 'string') return null;
  return { userId, githubId, deviceId, environmentId: typeof environmentId === 'string' ? environmentId : null, plan, maxDevices, ...(typeof tokenHash === 'string' ? { tokenHash } : {}) };
}

function safeSend(ws: WebSocket, frame: DirectoryToMachineFrame | DirectoryToClientFrame): void {
  try {
    ws.send(JSON.stringify(frame));
  } catch {
    // The socket is already closing; its close handler reconciles presence.
  }
}

function safeClose(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Already closed.
  }
}

function attachmentOf(ws: WebSocket): Attachment | null {
  return (ws.deserializeAttachment() as Attachment | null) ?? null;
}

function inboxEventFrame(event: PendingEvent): DirectoryToMachineFrame {
  return { type: 'inbox-event', eventId: event.eventId, inboxId: event.inboxId, receivedAt: event.receivedAt, sealed: bytesToBase64(event.sealed) };
}

function parseHeaders(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
    const out: Record<string, string> = {};
    for (const [key, v] of Object.entries(value)) if (typeof v === 'string') out[key] = v;
    return out;
  } catch {
    return {};
  }
}

/** The `environmentId` of a `/remove-machine` body: a string of 1-64 characters, else null. */
async function parseEnvironmentId(req: Request): Promise<string | null> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null) return null;
  const { environmentId } = body as Record<string, unknown>;
  return typeof environmentId === 'string' && environmentId.length >= 1 && environmentId.length <= 64 ? environmentId : null;
}

export class DirectoryHost {
  /** PAN-5701: wrong-secret inbox requests per client IP. */
  private readonly inboxFailures = new InboxFailureWindow();
  /**
   * PAN-7699: devices revoked since this object woke, so a socket or upgrade already under way cannot
   * write a deleted client row again. Memory is enough: that race lasts milliseconds, after it the
   * account Worker refuses the token, and a revoked device id is never active again.
   */
  private readonly revokedDevices = new Set<string>();
  /** PAN-8155: sockets closed for too many messages; whatever they still send is dropped. */
  private readonly overLimit = new WeakSet<WebSocket>();
  private state: DirectoryState = EMPTY_DIRECTORY;
  private inbox!: InboxStore;
  /** PAN-6140: install states, the install index and held integration events. */
  private integrations!: IntegrationAccountStore;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly deps: Deps,
  ) {
    // Answered by the runtime without waking the object (NFR-2356-2).
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    void ctx.blockConcurrencyWhile(async () => {
      for (const statement of SCHEMA) ctx.storage.sql.exec(statement);
      this.inbox = new InboxStore(ctx.storage.sql, { ...deps, randomUUID: () => crypto.randomUUID() });
      this.integrations = new IntegrationAccountStore(ctx.storage.sql, deps);
      this.state = loadDirectory(ctx.storage.sql);
    });
  }

  async fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (pathname === INTERNAL.inbox && req.method === 'POST') return this.intake(req);
    if (INTEGRATION_INTERNAL_PATHS.includes(pathname) && req.method === 'POST') return handleIntegrationInternal(pathname, req, this.integrationHost());
    if (pathname === ACCOUNT_PATHS.view && req.method === 'GET') {
      const online = new Set(this.registered().map((r) => r.environmentId));
      // The index, not the install objects: it is what `integration-forget` removes, and reading it changes nothing (PAN-7909).
      return json(accountView(this.state, online, this.deps.now(), relayCapBytes(this.env.RELAY_CAP_BYTES), (environmentId) => ({
        connections: this.integrations.installsFor(environmentId).map((row) => ({ provider: row.provider, name: row.workspaceName })),
        webhooks: this.inbox.countFor(environmentId),
      })));
    }
    if (pathname === ACCOUNT_PATHS.removeMachine && req.method === 'POST') return this.removeMachine(req);
    if (pathname === ACCOUNT_PATHS.deleteAccount && req.method === 'POST') return this.deleteAccount();
    if (pathname === ACCOUNT_PATHS.revokeDevice && req.method === 'POST') return this.revokeDevice(req);
    if (pathname !== INTERNAL.socket || !isWebSocketUpgrade(req)) return new Response(null, { status: 404 });
    const identity = parseIdentity(req.headers.get(HDR_IDENTITY));
    if (!identity) return new Response(null, { status: 400 });
    if (this.revokedDevices.has(identity.deviceId)) return new Response(null, { status: 401 });
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, [MACHINE_TAG]);
    server.serializeAttachment({ identity, environmentId: null, verifiedAt: this.deps.now() } satisfies Attachment);
    // PAN-6231: schedule the periodic device re-check so an idle socket is re-checked even if it
    // never sends an application frame (its keepalive `ping` is auto-answered, below, and never
    // reaches webSocketMessage).
    await this.rearm();
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * PAN-5701: the account Worker pushes a device revocation here; every open socket of that device
   * (or of the whole account, for `deviceId: null`) closes with 4001. PAN-7699: its client rows are
   * deleted first, so the `client-gone` of a closing socket finds no row to write back. Machines stay.
   */
  private async revokeDevice(req: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ error: 'bad_request' }, 400);
    }
    const deviceId = (body as { deviceId?: unknown } | null)?.deviceId;
    if (deviceId !== null && typeof deviceId !== 'string') return json({ error: 'bad_request' }, 400);
    const revoked = (id: string | undefined): boolean => id !== undefined && (deviceId === null || id === deviceId);
    const sockets = this.ctx.getWebSockets().filter((ws) => revoked(attachmentOf(ws)?.identity.deviceId));
    const clients = this.state.clients.filter((c) => revoked(c.deviceId));
    if (deviceId !== null) this.revokedDevices.add(deviceId);
    for (const ws of sockets) this.revokedDevices.add(attachmentOf(ws)!.identity.deviceId);
    for (const client of clients) this.revokedDevices.add(client.deviceId);
    await this.applyClient(null, { kind: 'forget-device', deviceId });
    for (const ws of sockets) safeClose(ws, CONNECT_CLOSE_CODES.unauthorized, 'device revoked');
    return json({ closed: sockets.length, forgotten: clients.length });
  }

  /**
   * PAN-5701: the backstop for a missed revocation push (device-recheck.ts). Runs beside frame
   * handling, never in front of it, and writes back a freshly read attachment. A revoked socket is
   * closed; its webSocketClose does the bookkeeping.
   */
  private async recheckSocket(ws: WebSocket): Promise<void> {
    // A socket already closing keeps its past-due check time but must never be re-checked or
    // re-armed for, or a revoked client that ignores the close would spin the alarm (PAN-6231).
    if (ws.readyState !== WebSocket.OPEN) return;
    const before = attachmentOf(ws);
    if (!before) return;
    const result = await recheckDevice({
      deviceId: before.identity.deviceId,
      state: before,
      now: this.deps.now(),
      deviceStatus: (deviceId) => this.env.ACCOUNT.deviceStatus!(deviceId),
      intervalMs: recheckIntervalMs(this.env.DEVICE_RECHECK_MS),
      // PAN-6231: close the socket if the account Worker's current token hash no longer matches the
      // one this socket authenticated with (an in-place token rotation).
      expectedTokenHash: before.identity.tokenHash,
      expectedPlan: before.identity.plan,
    });
    if (result.outcome === 'revoked') {
      safeClose(ws, CONNECT_CLOSE_CODES.unauthorized, 'device revoked');
      return;
    }
    if (result.outcome === 'plan-changed') {
      // 1012 (service restart) is no refusal: every released client reconnects after it, on the new plan.
      safeClose(ws, PLAN_CHANGED_CLOSE_CODE, 'plan changed');
      return;
    }
    if (result.outcome === 'skip') return;
    const current = attachmentOf(ws);
    if (current) ws.serializeAttachment({ ...current, ...result.next } satisfies Attachment);
  }



  /** PAN-8155: closes a socket with 1008 once its device is over FRAME_LIMIT; the client reconnects on its backoff. */
  private async enforceFrameLimit(ws: WebSocket, deviceId: string): Promise<void> {
    if (await frameAllowed(this.env.FRAME_LIMIT, `device:${deviceId}`)) return;
    this.overLimit.add(ws);
    safeClose(ws, 1008, 'too many messages');
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = attachmentOf(ws);
    if (!attachment || this.overLimit.has(ws)) return;
    if (this.revokedDevices.has(attachment.identity.deviceId)) {
      safeClose(ws, CONNECT_CLOSE_CODES.unauthorized, 'device revoked');
      return;
    }
    this.ctx.waitUntil(this.recheckSocket(ws).catch(() => undefined));
    // Beside the frame, never before it: a limiter call that delayed one frame could let the next overtake it.
    this.ctx.waitUntil(this.enforceFrameLimit(ws, attachment.identity.deviceId));
    const registeredAs = attachment.environmentId;
    const clientId = attachment.clientId ?? null;
    const decoded = decodeFrame(message, roleOf(attachment));
    const { deviceId, environmentId, plan, maxDevices } = attachment.identity;
    if (!decoded.ok) {
      if (clientId !== null) await this.applyClient(ws, { kind: 'client-bad-frame', clientId, reason: decoded.reason });
      else await this.apply(ws, { kind: 'bad-frame', registeredAs, reason: decoded.reason });
      return;
    }
    if (decoded.role === 'client') {
      const frame = decoded.frame;
      if (frame.type === 'hello-client') {
        await this.applyClient(ws, { kind: 'hello-client', registeredAs: clientId, identity: { deviceId, environmentId, plan, maxDevices }, frame });
      } else if (clientId !== null) {
        // Only a client socket decodes later client frames (D-4), so clientId is set here.
        await this.applyClient(ws, { kind: 'client-frame', clientId, frame });
      }
      return;
    }
    const frame = decoded.frame;
    if (frame.type === 'hello') {
      const fingerprint = await keyFingerprint(frame.publicKeyHex);
      await this.apply(ws, { kind: 'hello', registeredAs, identity: { deviceId, environmentId, plan, maxDevices }, frame, fingerprint });
      return;
    }
    await this.apply(ws, { kind: 'frame', registeredAs, frame });
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    // Answer the client's close frame so its close completes now, not at the runtime's timeout.
    safeClose(ws, 1000, 'closed');
    await this.onSocketGone(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.onSocketGone(ws);
  }

  /** D-2356-18 expiry and nack re-sends. Due events for an offline machine wait for its welcome. */
  async alarm(): Promise<void> {
    const now = this.deps.now();
    this.inbox.expire(now);
    const due = this.inbox.dueRetries(now);
    this.sendEvents(due);
    this.inbox.markSent(due.map((e) => e.eventId));
    await integrationAlarm(this.integrationHost(), now);
    // PAN-6231: re-check every open socket's device on the timer, independent of incoming frames, so
    // an idle socket whose revocation push was missed is still closed. recheckSocket itself skips a
    // socket that is not yet due, so this calls the account Worker only for the sockets that are.
    await this.recheckDueSockets();
    await this.rearm();
  }

  /** PAN-6231: re-check each open machine socket's device (recheckSocket skips those not yet due). */
  private async recheckDueSockets(): Promise<void> {
    for (const ws of this.ctx.getWebSockets(MACHINE_TAG)) {
      await this.recheckSocket(ws).catch(() => undefined);
    }
  }

  /** PAN-6231: the earliest time any open socket's device re-check is due; null when none applies. */
  private nextRecheckAlarm(): number | null {
    const sockets = [...this.ctx.getWebSockets(MACHINE_TAG)].map((ws) => {
      const attachment = attachmentOf(ws);
      return { open: ws.readyState === WebSocket.OPEN, deviceId: attachment?.identity.deviceId, state: attachment ?? {} };
    });
    return nextRecheckAlarmAt(sockets, this.deps.now(), recheckIntervalMs(this.env.DEVICE_RECHECK_MS));
  }

  /** The account page's Remove (PAN-4959 WI-2): `{ environmentId }`, with no calling socket. */
  private async removeMachine(req: Request): Promise<Response> {
    const environmentId = await parseEnvironmentId(req);
    if (environmentId === null) return json({ error: 'bad_request' }, 400);
    if (!this.state.machines.some((m) => m.environmentId === environmentId)) return json({ error: 'unknown_machine' }, 404);
    await this.apply(null, { kind: 'remove-machine', environmentId });
    return json({ removed: true });
  }

  /**
   * Account deletion (PAN-4959 WI-3, D-6): closes every machine and phone socket with 4001, empties
   * every table and keeps the schema, which only the constructor creates. Idempotent. While an
   * integration install could not be uninstalled, its index row stays and the answer is 503, so the
   * account Worker's deletion job calls again (PAN-7695 D-7).
   */
  private async deleteAccount(): Promise<Response> {
    // PAN-6140 FR-12: revoke and wipe every integration install before the tables go.
    await uninstallAllIntegrations(this.integrationHost());
    for (const ws of this.ctx.getWebSockets(MACHINE_TAG)) safeClose(ws, CONNECT_CLOSE_CODES.unauthorized, 'account deleted');
    // Counted here, with no await before the tables go, so an install that came meanwhile counts too.
    const left = this.integrations.installs().length;
    for (const table of ACCOUNT_TABLES) {
      if (table !== 'integration_installs' || left === 0) this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
    }
    await this.ctx.storage.deleteAlarm();
    this.state = EMPTY_DIRECTORY;
    if (left > 0) {
      logFrame('delete-account', null, 'uninstall_failed');
      return json({ error: 'uninstall_failed' }, 503);
    }
    logFrame('delete-account', null, 'ok');
    return json({ deleted: true });
  }

  /** A webhook event for one of this account's inboxes (the Worker already capped the body). */
  private async intake(req: Request): Promise<Response> {
    // PAN-5701: refuse a wrong secret before reading the body. The secret is checked first, so a
    // valid delivery is never throttled by its address (GitHub and Stripe share IP ranges); only
    // wrong secrets count toward an address's limit.
    const secretHash = req.headers.get(HDR_INBOX_SECRET_HASH) ?? '';
    if (!this.inbox.knows(secretHash)) {
      const client = inboxClientKey(req.headers.get(HDR_INBOX_CLIENT_IP) ?? '');
      const now = this.deps.now();
      if (this.inboxFailures.blocked(client, now)) return json({ error: 'rate limited' }, 429, { 'Retry-After': '60' });
      this.inboxFailures.record(client, now);
      logFrame('inbox-event', null, '404');
      return json(NOT_FOUND, 404);
    }
    const read = await readCapped(req, INBOX_BODY_MAX_BYTES);
    if (!read.ok) return json({ error: 'event too large for the directory inbox' }, 413);
    const result = this.inbox.intake({
      secretHash,
      headers: parseHeaders(req.headers.get(HDR_INBOX_HEADERS)),
      body: read.body,
      plan: this.state.plan,
      publicKeyHexOf: (env) => this.state.machines.find((m) => m.environmentId === env)?.publicKeyHex ?? null,
    });
    if (result.status === 202) {
      const sent = this.sendEvents([result.event]);
      if (sent.length > 0) this.inbox.markSent(sent);
      await this.rearm();
      logFrame('inbox-event', result.event.environmentId, sent.length > 0 ? 'delivered' : 'held');
      return json(result.body, 202);
    }
    logFrame('inbox-event', null, String(result.status));
    if (result.status === 404) return json(NOT_FOUND, 404);
    if (result.status === 429) return json(result.body, 429, { 'Retry-After': String(result.retryAfter) });
    return json(result.body, result.status);
  }

  /** Sends each event to its machine's open sockets; returns the ids that reached a socket. */
  private sendEvents(events: readonly PendingEvent[]): string[] {
    const sockets = this.registered();
    const sent: string[] = [];
    for (const event of events) {
      const targets = sockets.filter((r) => r.environmentId === event.environmentId);
      for (const { ws } of targets) safeSend(ws, inboxEventFrame(event));
      if (targets.length > 0) sent.push(event.eventId);
    }
    return sent;
  }

  private async rearm(): Promise<void> {
    const times = [this.inbox.nextAlarm(), this.integrations.nextAlarm(), this.nextRecheckAlarm()].filter((t): t is number => t !== null);
    const at = times.length === 0 ? null : Math.min(...times);
    if (at === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(at);
  }

  /** Open sockets with a role, optionally excluding one. Every socket carries MACHINE_TAG (D-1). */
  private openOf(role: SocketRole, except: WebSocket | null): Array<{ ws: WebSocket; id: string }> {
    const out: Array<{ ws: WebSocket; id: string }> = [];
    for (const ws of this.ctx.getWebSockets(MACHINE_TAG)) {
      if (ws === except || ws.readyState !== WebSocket.OPEN) continue;
      const attachment = attachmentOf(ws);
      if (!attachment || roleOf(attachment) !== role) continue;
      const id = role === 'client' ? attachment.clientId : attachment.environmentId;
      if (id) out.push({ ws, id });
    }
    return out;
  }

  /** Open sockets bound to a machine, optionally excluding one. Phone sockets are never listed (H-2). */
  private registered(except: WebSocket | null = null): Array<{ ws: WebSocket; environmentId: string }> {
    return this.openOf('machine', except).map(({ ws, id }) => ({ ws, environmentId: id }));
  }

  /** Open sockets bound to a phone, optionally excluding one (PAN-4829). */
  private registeredClients(except: WebSocket | null = null): Array<{ ws: WebSocket; clientId: string }> {
    return this.openOf('client', except).map(({ ws, id }) => ({ ws, clientId: id }));
  }

  /**
   * A machine or phone goes offline only when no other open socket is bound to it (a replaced
   * socket must not).
   */
  private async onSocketGone(ws: WebSocket): Promise<void> {
    const attachment = attachmentOf(ws);
    if (!attachment) return;
    const role = roleOf(attachment);
    if (role === 'client') {
      const clientId = attachment.clientId as string;
      if (this.registeredClients(ws).some((r) => r.clientId === clientId)) return;
      await this.applyClient(ws, { kind: 'client-gone', clientId });
      return;
    }
    const environmentId = attachment.environmentId;
    if (role !== 'machine' || !environmentId) return;
    if (this.registered(ws).some((r) => r.environmentId === environmentId)) return;
    await this.apply(ws, { kind: 'socket-gone', registeredAs: environmentId });
  }

  /** PAN-6140: what integrations/account-store.ts may use of this DO. */
  private integrationHost(): IntegrationHost {
    return {
      env: this.env,
      store: this.integrations,
      accountDoId: this.ctx.id.toString(),
      broadcastChanged: () => {
        for (const { ws } of this.registered()) safeSend(ws, { type: 'integration-changed' });
      },
      machine: (environmentId) => {
        const row = this.state.machines.find((m) => m.environmentId === environmentId);
        return row ? { label: row.label, publicKeyHex: row.publicKeyHex } : null;
      },
      sendToMachine: (environmentId, frame) => {
        const targets = this.registered().filter((r) => r.environmentId === environmentId);
        for (const { ws } of targets) safeSend(ws, frame);
        return targets.length > 0;
      },
      rearm: () => this.rearm(),
    };
  }

  /** The reducer context for an event on `ws`: who else is online, excluding `ws` itself (null ⇒ every socket). */
  private context(ws: WebSocket | null): ReduceContext {
    const config = parseConfig(this.env);
    return {
      now: this.deps.now(),
      online: new Set(this.registered(ws).map((r) => r.environmentId)),
      onlineClients: new Set(this.registeredClients(ws).map((r) => r.clientId)),
      stunUrls: config.ok ? config.config.stunUrls : [],
      relayCapBytes: relayCapBytes(this.env.RELAY_CAP_BYTES),
      turnConfigured: parseTurnConfig(this.env) !== null,
    };
  }

  /** `ws` is null for an event no socket sent (PAN-4959 D-5: the account page's remove-machine). */
  private async apply(ws: WebSocket | null, event: DirectoryEvent): Promise<void> {
    const { state, effects } = reduce(this.state, event, this.context(ws));
    this.state = state;
    await this.execute(ws, effects);
  }

  /** Phone events go to the client reducer (PAN-4829 D-5); effects run through the same executor. */
  private async applyClient(ws: WebSocket | null, event: ClientEvent): Promise<void> {
    const { state, effects } = reduceClient(this.state, event, this.context(ws));
    this.state = state;
    await this.execute(ws, effects);
  }

  /** The second step of a push (PAN-4830 D-1), reduced against the state current after delivery. */
  private async applyPushOutcome(ws: WebSocket, event: PushOutcomeEvent): Promise<void> {
    const { state, effects } = reducePushOutcome(this.state, event);
    this.state = state;
    await this.execute(ws, effects);
  }

  /**
   * The second step of a Live Activity push (PAN-4839), reduced against the state current after
   * delivery. Its effects write storage and logs only, so it needs no socket.
   */
  private async applyActivityOutcome(ws: WebSocket | null, event: ActivityOutcomeEvent): Promise<void> {
    const { state, effects } = reduceActivityOutcome(this.state, event);
    this.state = state;
    await this.execute(ws, effects);
  }

  private resolve(self: WebSocket | null, to: Target): WebSocket[] {
    if (to === 'self') return self ? [self] : [];
    if (to === 'clients') return this.registeredClients(self).map((r) => r.ws);
    if (typeof to === 'object' && 'clientId' in to) {
      return this.registeredClients(self).filter((r) => r.clientId === to.clientId).map((r) => r.ws);
    }
    const others = this.registered(self);
    if (to === 'others') return others.map((r) => r.ws);
    if (to === 'all') return self ? [self, ...others.map((r) => r.ws)] : others.map((r) => r.ws);
    return others.filter((r) => r.environmentId === to.environmentId).map((r) => r.ws);
  }

  /** Persistence, then registration, then sends (and TURN answers), then closes, then logs. */
  private async execute(self: WebSocket | null, effects: DirectoryEffect[]): Promise<void> {
    const order: Record<DirectoryEffect['kind'], number> = {
      'put-plan': 0,
      'put-machine': 0,
      'delete-machine': 0,
      'put-approval': 0,
      'delete-approval': 0,
      'put-relay-usage': 0,
      'inbox-delete': 0,
      'inbox-ack': 0,
      'inbox-nack': 0,
      'inbox-forget': 0,
      'integration-ack': 0,
      'integration-nack': 0,
      'put-client': 0,
      'put-client-push': 0,
      'put-push-window': 0,
      'put-client-activity': 0,
      'put-activity-report': 0,
      'put-activity-window': 0,
      'put-held-prefs': 0,
      'delete-held-prefs': 0,
      'put-prefs-window': 0,
      'delete-client': 0,
      register: 1,
      'register-client': 1,
      send: 2,
      'fetch-turn': 2,
      'deliver-push': 2,
      'deliver-activity': 2,
      'inbox-create': 2,
      'inbox-deliver': 2,
      'integration-request': 2,
      'integration-deliver': 2,
      'integration-forget': 2,
      close: 3,
      log: 4,
    };
    const sorted = effects.map((e, i) => ({ e, i })).sort((a, b) => order[a.e.kind] - order[b.e.kind] || a.i - b.i);
    const sql = this.ctx.storage.sql;
    // Read lazily: a `register` effect earlier in this run binds the socket to its machine.
    const selfEnv = (): string | null => (self ? (attachmentOf(self)?.environmentId ?? null) : null);
    let inboxChanged = false;
    for (const { e } of sorted) {
      switch (e.kind) {
        case 'put-plan':
          sql.exec(`INSERT INTO meta (key, value) VALUES ('plan', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, e.plan);
          break;
        case 'put-machine': {
          const r = e.row;
          sql.exec(
            `INSERT INTO machines (environment_id, label, public_key_hex, fingerprint, endpoints_json, server_version, device_id, registered_at, last_seen_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(environment_id) DO UPDATE SET label = excluded.label, public_key_hex = excluded.public_key_hex,
               fingerprint = excluded.fingerprint, endpoints_json = excluded.endpoints_json, server_version = excluded.server_version,
               device_id = excluded.device_id, last_seen_at = excluded.last_seen_at`,
            r.environmentId, r.label, r.publicKeyHex, r.fingerprint, JSON.stringify(r.endpoints), r.serverVersion, r.deviceId,
            r.registeredAt, r.lastSeenAt,
          );
          break;
        }
        case 'delete-machine':
          sql.exec('DELETE FROM machines WHERE environment_id = ?', e.environmentId);
          sql.exec(DELETE_MACHINE_ACTIVITY_REPORTS_SQL, e.environmentId);
          sql.exec(DELETE_MACHINE_HELD_PREFS_SQL, e.environmentId);
          break;
        case 'put-approval': {
          const r = e.row;
          sql.exec(
            'INSERT INTO approvals (request_id, from_env, to_env, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
            r.requestId, r.fromEnv, r.toEnv, r.createdAt, r.expiresAt,
          );
          break;
        }
        case 'delete-approval':
          sql.exec('DELETE FROM approvals WHERE request_id = ?', e.requestId);
          break;
        case 'put-relay-usage':
          sql.exec(
            'INSERT INTO relay_usage (month, bytes) VALUES (?, ?) ON CONFLICT(month) DO UPDATE SET bytes = excluded.bytes',
            e.usage.month, e.usage.bytes,
          );
          break;
        case 'inbox-create': {
          const self$ = selfEnv();
          if (!self || !self$) break;
          const config = parseConfig(this.env);
          if (!config.ok) {
            safeSend(self, { type: 'error', code: 'unsupported', message: 'the inbox is not configured', requestId: e.requestId });
            break;
          }
          const { inboxId, secret } = await this.inbox.create(self$);
          const url = `${config.config.publicBaseUrl}/h/${this.ctx.id.toString()}.${secret}`;
          safeSend(self, { type: 'inbox-created', requestId: e.requestId, inboxId, url });
          break;
        }
        case 'inbox-delete': {
          const self$ = selfEnv();
          if (self$) inboxChanged = this.inbox.delete(e.inboxId, self$) || inboxChanged;
          break;
        }
        case 'inbox-ack': {
          const self$ = selfEnv();
          if (self$) this.inbox.ack(e.eventId, self$);
          inboxChanged = true;
          break;
        }
        case 'inbox-nack': {
          const self$ = selfEnv();
          if (self$) this.inbox.nack(e.eventId, self$, e.retryAfterSeconds);
          inboxChanged = true;
          break;
        }
        case 'inbox-forget':
          this.inbox.deleteForMachine(e.environmentId);
          inboxChanged = true;
          break;
        case 'inbox-deliver': {
          const self$ = selfEnv();
          if (!self || !self$) break;
          const pending = this.inbox.pendingFor(self$);
          for (const event of pending) safeSend(self, inboxEventFrame(event));
          this.inbox.markSent(pending.map((p) => p.eventId));
          break;
        }
        case 'integration-ack': {
          const self$ = selfEnv();
          if (self$) this.integrations.ack(e.eventId, self$);
          inboxChanged = true;
          break;
        }
        case 'integration-nack': {
          const self$ = selfEnv();
          if (self$) this.integrations.nack(e.eventId, self$, e.retryAfterSeconds);
          inboxChanged = true;
          break;
        }
        case 'integration-deliver': {
          const self$ = selfEnv();
          if (self$) deliverIntegrationEvents(this.integrationHost(), self$);
          break;
        }
        case 'integration-forget':
          await forgetIntegrationMachine(this.integrationHost(), e.environmentId);
          inboxChanged = true;
          break;
        case 'integration-request': {
          const self$ = selfEnv();
          if (!self || !self$) break;
          const machine = this.state.machines.find((m) => m.environmentId === self$);
          await handleIntegrationRequest(e.frame, {
            ...this.integrationHost(),
            environmentId: self$,
            publicKeyHex: machine?.publicKeyHex ?? null,
            send: (frame) => safeSend(self, frame),
          });
          break;
        }
        case 'fetch-turn': {
          if (!self) break;
          // PAN-5701: at most TURN_MINTS_PER_WINDOW successful mints per device per window, in storage.
          // Reserve before the await (other messages run during it); release on failure.
          const deviceId = attachmentOf(self)?.identity.deviceId ?? '';
          const now = this.deps.now();
          if (!reserveTurnMint(this.ctx.storage.sql, deviceId, now)) {
            safeSend(self, { type: 'error', code: 'turn_unavailable', message: 'too many relay credential requests; try again in a few minutes', requestId: e.requestId });
            break;
          }
          let result: Awaited<ReturnType<typeof fetchIceServers>>;
          try {
            result = await fetchIceServers(parseTurnConfig(this.env), this.deps);
          } catch (error) {
            releaseTurnMint(this.ctx.storage.sql, deviceId, now);
            throw error;
          }
          if (!result.ok) releaseTurnMint(this.ctx.storage.sql, deviceId, now);
          safeSend(
            self,
            result.ok
              ? { type: 'ice-servers', requestId: e.requestId, iceServers: result.iceServers }
              : { type: 'error', code: 'turn_unavailable', message: 'relay credentials are not available', requestId: e.requestId },
          );
          break;
        }
        case 'put-client': {
          const r = e.row;
          sql.exec(PUT_CLIENT_SQL, r.clientId, r.label, r.publicKeyHex, r.platform, r.appVersion, r.deviceId, r.registeredAt, r.lastSeenAt);
          break;
        }
        case 'put-client-push': {
          const r = e.registration;
          sql.exec(PUT_CLIENT_PUSH_SQL, r?.platform ?? null, r?.token ?? null, r?.apsEnvironment ?? null, e.clientId);
          break;
        }
        case 'put-push-window':
          sql.exec(PUT_PUSH_WINDOW_SQL, JSON.stringify(e.window));
          break;
        case 'deliver-push': {
          if (!self) break;
          const outcome = await deliverPush(e, { config: parsePushConfig(this.env), fetch: this.deps.fetch, now: this.deps.now });
          // Other events ran during the await (H-2): read the socket's machine and the state only now.
          await this.applyPushOutcome(self, { requestId: e.requestId, clientId: e.clientId, environmentId: selfEnv(), token: e.registration.token, outcome });
          break;
        }
        case 'put-client-activity':
        case 'put-activity-report':
        case 'put-activity-window':
          writeActivityEffect(sql, e);
          break;
        case 'deliver-activity': {
          const outcome = await deliverActivity(e, { config: parsePushConfig(this.env), fetch: this.deps.fetch, now: this.deps.now });
          // Other events ran during the await: reduce against the state current now.
          await this.applyActivityOutcome(self, { clientId: e.clientId, token: e.token, outcome });
          break;
        }
        case 'delete-client':
          sql.exec('DELETE FROM clients WHERE client_id = ?', e.clientId);
          for (const statement of DELETE_CLIENT_ACTIVITY_ROWS_SQL) sql.exec(statement, e.clientId);
          sql.exec(DELETE_CLIENT_HELD_PREFS_SQL, e.clientId);
          break;
        case 'put-held-prefs': {
          const r = e.row;
          sql.exec(PUT_HELD_PREFS_SQL, r.clientId, r.environmentId, r.id, r.revision, r.box, r.storedAt);
          break;
        }
        case 'delete-held-prefs':
          sql.exec(DELETE_HELD_PREFS_SQL, e.clientId, e.environmentId);
          break;
        case 'put-prefs-window':
          sql.exec(PUT_PREFS_WINDOW_SQL, JSON.stringify(e.window));
          break;
        case 'register-client': {
          if (!self) break;
          const attachment = attachmentOf(self);
          if (attachment) self.serializeAttachment({ ...attachment, clientId: e.clientId } satisfies Attachment);
          break;
        }
        case 'register': {
          if (!self) break;
          const attachment = attachmentOf(self);
          if (attachment) self.serializeAttachment({ ...attachment, environmentId: e.environmentId } satisfies Attachment);
          break;
        }
        case 'send':
          for (const ws of this.resolve(self, e.to)) safeSend(ws, e.frame);
          break;
        case 'close':
          for (const ws of this.resolve(self, e.to)) safeClose(ws, e.code, e.reason);
          break;
        case 'log':
          logFrame(e.type, e.environmentId, e.outcome, e.clientId);
          break;
      }
    }
    if (inboxChanged) await this.rearm();
  }
}
