/**
 * The account directory's rules as a pure reducer (PRD PAN-2356 WI-5, D-2356-4), following the
 * share service's room-state.ts: `reduce(state, event, ctx) → { state, effects }`.
 *
 * The Durable Object glue (directory.ts) owns sockets and SQL storage. It hands the reducer the
 * current registry, the event and which machines are online, then runs the effects: persistence
 * first, then socket registration, then sends, then closes. The reducer never mutates its input.
 */
import {
  APPROVAL_TTL_MS,
  CONNECT_CLOSE_CODES,
  CONNECT_PROTOCOL_VERSION,
  FREE_MACHINE_LIMIT_MESSAGE,
  INBOX_PLAN_MESSAGE,
  planAllowsInbox,
  planAllowsRelay,
  wirePlanOf,
} from '../../../packages/contracts/src/connect.ts';
import type {
  ApsEnvironment,
  ClientPlatform,
  ConnectErrorCode,
  ConnectPlan,
  DirectoryEndpoint,
  DirectoryMachine,
  DirectoryToClientFrame,
  DirectoryToMachineFrame,
  MachineToDirectoryFrame,
  PushUrgency,
} from '../../../packages/contracts/src/connect.ts';
import { pushActivityAnswer, withoutMachineReports } from './activity-state.ts';
import type { ActivityRegistration, ActivityReport } from './activity-state.ts';
import { iceServersAnswer, relayUsageAnswer } from './ice-relay.ts';
import { heldPrefsSends, prefsAckAnswer, withoutMachinePrefs } from './prefs-state.ts';
import { pushAnswer } from './push-state.ts';
import type { PushWindow } from './push-state.ts';
import type { PushRegistration } from './push/config.ts';
import { relayStatusOf } from './relay-meter.ts';
import type { RelayUsage } from './relay-meter.ts';

/** One registered machine: a row of the `machines` table. */
export interface MachineRow {
  readonly environmentId: string;
  readonly label: string;
  readonly publicKeyHex: string;
  readonly fingerprint: string;
  readonly endpoints: readonly DirectoryEndpoint[];
  readonly serverVersion: string;
  readonly deviceId: string;
  /** Unix milliseconds. */
  readonly registeredAt: number;
  /** Unix milliseconds. */
  readonly lastSeenAt: number;
}

/** One registered client: a phone or a connector (PAN-4829, PAN-4927 D-18). Never a machine. */
export interface ClientRow {
  readonly clientId: string;
  readonly label: string;
  readonly publicKeyHex: string;
  readonly platform: ClientPlatform;
  readonly appVersion: string;
  readonly deviceId: string;
  /** Unix milliseconds. */
  readonly registeredAt: number;
  /** Unix milliseconds. */
  readonly lastSeenAt: number;
  /** The phone's APNs or FCM token (PAN-4830); written only by `push-register` and `push-unregister`. */
  readonly push: PushRegistration | null;
  /** The phone's Live Activity token (PAN-4839); written only by `activity-register`, `activity-unregister` and outcomes. */
  readonly activity: ActivityRegistration | null;
}

/** A pending approval request (D-2356-9): a row of the `approvals` table. */
export interface ApprovalRow {
  readonly requestId: string;
  readonly fromEnv: string;
  /** null ⇒ every other machine of the account may approve. */
  readonly toEnv: string | null;
  /** Unix milliseconds. */
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** A prefs box the directory holds for one machine (PAN-5022 D-6): a row of `held_prefs`. */
export interface HeldPrefsRow {
  readonly clientId: string;
  readonly environmentId: string;
  /** The `requestId` of the `prefs-store` that made it; a `prefs-ack` must name it. */
  readonly id: string;
  readonly revision: number;
  /** Base64; the directory never reads or logs it. */
  readonly box: string;
  /** Unix ms. */
  readonly storedAt: number;
}

export interface DirectoryState {
  /** The account plan last seen on a `hello`; null before the first one. */
  readonly plan: ConnectPlan | null;
  /** In registration order. */
  readonly machines: readonly MachineRow[];
  /** Registered clients (phones and connectors) in registration order (PAN-4829); they never count as machines. */
  readonly clients: readonly ClientRow[];
  /** Pending approvals, oldest first. Expired rows are dropped lazily on every event. */
  readonly approvals: readonly ApprovalRow[];
  /** The latest `relay_usage` row; a row from an earlier month counts as zero. */
  readonly relay: RelayUsage | null;
  /** This UTC minute's accepted pushes (PAN-4830 D-8), persisted as the `meta` row `push_window`. */
  readonly pushWindow: PushWindow | null;
  /** Each machine's last Live Activity counts per phone (PAN-4839 D-3). */
  readonly activityReports: readonly ActivityReport[];
  /** This UTC minute's Live Activity pushes, apart from `pushWindow` (meta row `activity_window`). */
  readonly activityWindow: PushWindow | null;
  /** Prefs boxes held per (phone, machine) until the machine acknowledges them (PAN-5022 D-6), oldest first. */
  readonly heldPrefs: readonly HeldPrefsRow[];
  /** This UTC minute's accepted `prefs-store` frames (PAN-5022 D-10, meta row `prefs_window`). */
  readonly prefsWindow: PushWindow | null;
}

export const MAX_PENDING_APPROVALS_PER_MACHINE = 1;
export const MAX_PENDING_APPROVALS_PER_ACCOUNT = 5;

/** What the Worker verified about the device behind a socket (from `X-Connect-Identity`). */
export interface SocketIdentity {
  readonly deviceId: string;
  /** PAN-5700: the device's environment; '' when the account Worker reports none; null from an account Worker that predates the field. */
  readonly environmentId: string | null;
  readonly plan: ConnectPlan;
  readonly maxDevices: number | null;
}

type HelloFrame = Extract<MachineToDirectoryFrame, { type: 'hello' }>;
/** PAN-6140: the machine requests integrations/account-store.ts answers (WI-7). */
export type IntegrationRequestFrame = Extract<
  MachineToDirectoryFrame,
  { type: 'integration-install-start' | 'integration-list' | 'integration-allowlist' | 'integration-token' | 'integration-chat' | 'integration-uninstall' }
>;
type LaterFrame = Exclude<MachineToDirectoryFrame, { type: 'hello' }>;

/**
 * `registeredAs` is the environment id the event's own socket is bound to, or null before its
 * `hello`. `fingerprint` on a hello is computed by the glue with WebCrypto.
 */
export type DirectoryEvent =
  | { readonly kind: 'hello'; readonly registeredAs: string | null; readonly identity: SocketIdentity; readonly frame: HelloFrame; readonly fingerprint: string }
  | { readonly kind: 'frame'; readonly registeredAs: string | null; readonly frame: LaterFrame }
  | { readonly kind: 'bad-frame'; readonly registeredAs: string | null; readonly reason: 'bad_frame' | 'unsupported' }
  | { readonly kind: 'socket-gone'; readonly registeredAs: string }
  /** The account page removes a machine (PAN-4959 D-5). No socket made the request, so nothing goes to `self`. */
  | { readonly kind: 'remove-machine'; readonly environmentId: string };

export interface ReduceContext {
  /** Unix milliseconds. */
  readonly now: number;
  /** Environment ids with an open registered socket, not counting the event's own socket. */
  readonly online: ReadonlySet<string>;
  /** STUN servers handed out for `ice-servers { relay: false }` (the `STUN_URLS` var). */
  readonly stunUrls: readonly string[];
  /** Monthly relay allowance in bytes (`RELAY_MONTHLY_CAP_BYTES` unless `RELAY_CAP_BYTES` overrides it). */
  readonly relayCapBytes: number;
  /** Both TURN secrets are set. */
  readonly turnConfigured: boolean;
  /** Client ids with an open registered socket, not counting the event's own socket; absent ⇒ none (PAN-4829). */
  readonly onlineClients?: ReadonlySet<string>;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

export const onlineClientsOf = (ctx: ReduceContext): ReadonlySet<string> => ctx.onlineClients ?? EMPTY_SET;

/**
 * Socket targets. `self` is the event's socket; `others` is every other registered **machine**
 * socket; `all` is self plus the other machines; `{ environmentId }` is that machine's registered
 * sockets except the event's own. `clients` is every registered client socket except self, and
 * `{ clientId }` is that client's sockets except self (PAN-4829).
 */
export type Target =
  | 'self'
  | 'others'
  | 'all'
  | 'clients'
  | { readonly environmentId: string }
  | { readonly clientId: string };

export type DirectoryEffect =
  | { readonly kind: 'put-plan'; readonly plan: ConnectPlan }
  | { readonly kind: 'put-machine'; readonly row: MachineRow }
  | { readonly kind: 'delete-machine'; readonly environmentId: string }
  | { readonly kind: 'put-approval'; readonly row: ApprovalRow }
  | { readonly kind: 'delete-approval'; readonly requestId: string }
  | { readonly kind: 'put-relay-usage'; readonly usage: RelayUsage }
  /** Mint TURN credentials and answer the event's socket with `ice-servers` or `turn_unavailable`. */
  | { readonly kind: 'fetch-turn'; readonly requestId: string }
  /** Inbox operations (inbox.ts) for the event's machine; the glue re-arms the alarm after them. */
  | { readonly kind: 'inbox-create'; readonly requestId: string }
  | { readonly kind: 'inbox-delete'; readonly inboxId: string }
  | { readonly kind: 'inbox-ack'; readonly eventId: string }
  | { readonly kind: 'inbox-nack'; readonly eventId: string; readonly retryAfterSeconds: number }
  /** Send every held event for the event's machine to its socket (after `welcome`). */
  | { readonly kind: 'inbox-deliver' }
  | { readonly kind: 'inbox-forget'; readonly environmentId: string }
  /** PAN-6140: one integration request, answered to the requesting socket (no plan check, D-6140-18). */
  | { readonly kind: 'integration-request'; readonly frame: IntegrationRequestFrame }
  /** PAN-6140 WI-8: held integration events (D-6140-8) and machine teardown (D-6140-14). */
  | { readonly kind: 'integration-ack'; readonly eventId: string }
  | { readonly kind: 'integration-nack'; readonly eventId: string; readonly retryAfterSeconds: number }
  | { readonly kind: 'integration-deliver' }
  | { readonly kind: 'integration-forget'; readonly environmentId: string }
  | { readonly kind: 'register'; readonly environmentId: string }
  /** Phone registry (PAN-4829): upsert or delete a `clients` row, and bind the event's socket to a client. */
  | { readonly kind: 'put-client'; readonly row: ClientRow }
  | { readonly kind: 'delete-client'; readonly clientId: string }
  | { readonly kind: 'register-client'; readonly clientId: string }
  /** Store or clear a phone's push registration (PAN-4830 D-5); `put-client` never touches it. */
  | { readonly kind: 'put-client-push'; readonly clientId: string; readonly registration: PushRegistration | null }
  | { readonly kind: 'put-push-window'; readonly window: PushWindow }
  /** Send one push to APNs or FCM, then feed the outcome back through `reducePushOutcome` (D-1). */
  | {
    readonly kind: 'deliver-push';
    readonly requestId: string;
    readonly clientId: string;
    readonly registration: PushRegistration;
    readonly sealed: string;
    readonly urgency: PushUrgency;
    readonly collapseId: string;
  }
  /** Live Activity (PAN-4839): store or clear a phone's activity registration, a report, and the rate window. */
  | { readonly kind: 'put-client-activity'; readonly clientId: string; readonly registration: ActivityRegistration | null }
  | { readonly kind: 'put-activity-report'; readonly report: ActivityReport }
  | { readonly kind: 'put-activity-window'; readonly window: PushWindow }
  /** Send one Live Activity update to APNs, then feed the outcome back through `reduceActivityOutcome`. */
  | {
    readonly kind: 'deliver-activity';
    readonly clientId: string;
    readonly token: string;
    readonly apsEnvironment: ApsEnvironment;
    readonly needsYou: number;
    readonly running: number;
    readonly priority: 'high' | 'normal';
  }
  /** PAN-5022: store or delete a held prefs row, and the `prefs-store` rate window. */
  | { readonly kind: 'put-held-prefs'; readonly row: HeldPrefsRow }
  | { readonly kind: 'delete-held-prefs'; readonly clientId: string; readonly environmentId: string }
  | { readonly kind: 'put-prefs-window'; readonly window: PushWindow }
  | { readonly kind: 'send'; readonly to: Target; readonly frame: DirectoryToMachineFrame | DirectoryToClientFrame }
  | { readonly kind: 'close'; readonly to: Target; readonly code: number; readonly reason: string }
  | {
    readonly kind: 'log';
    readonly type: string;
    readonly environmentId: string | null;
    readonly outcome: string;
    /** Set for a phone's events; logged beside the frame type, never its label or key. */
    readonly clientId?: string;
  };

export interface ReduceResult {
  readonly state: DirectoryState;
  readonly effects: DirectoryEffect[];
}

export const EMPTY_DIRECTORY: DirectoryState = {
  plan: null,
  machines: [],
  clients: [],
  approvals: [],
  relay: null,
  pushWindow: null,
  activityReports: [],
  activityWindow: null,
  heldPrefs: [],
  prefsWindow: null,
};

export function toDirectoryMachines(machines: readonly MachineRow[], online: ReadonlySet<string>): DirectoryMachine[] {
  return machines.map((row) => ({
    environmentId: row.environmentId,
    label: row.label,
    publicKeyHex: row.publicKeyHex,
    fingerprint: row.fingerprint,
    online: online.has(row.environmentId),
    lastSeenAt: new Date(row.lastSeenAt).toISOString(),
    serverVersion: row.serverVersion,
    endpoints: row.endpoints,
  }));
}

/** PAN-5888: the refusal of a `forget` that names another machine. */
export const FORGET_SELF_ONLY_MESSAGE = 'A machine can only remove itself; remove another machine on your account page at overdeck.ai';

export function errorFrame(code: ConnectErrorCode, message: string, extra?: { requestId?: string; session?: string }): DirectoryToMachineFrame {
  return { type: 'error', code, message, ...extra };
}

/**
 * A `directory` frame for the other machines and every phone (PAN-4829 FR-5). Approvals and inbox
 * frames never use this: `others` stays machine-only, so phones never receive them.
 */
function broadcastDirectory(machines: DirectoryMachine[]): DirectoryEffect[] {
  const frame = { type: 'directory', machines } as const;
  return [
    { kind: 'send', to: 'others', frame },
    { kind: 'send', to: 'clients', frame },
  ];
}

/** True when a live approval lets `a` and `b` exchange approval signals, in either direction. */
function approvalBetween(approvals: readonly ApprovalRow[], a: string, b: string): boolean {
  const pairs = (from: string, to: string) => (r: ApprovalRow) => r.fromEnv === from && (r.toEnv === null || r.toEnv === to);
  return approvals.some(pairs(a, b)) || approvals.some(pairs(b, a));
}

/** The `approval-request` frame for a row, or null when its requester left the directory. */
function approvalFrame(row: ApprovalRow, machines: readonly MachineRow[]): DirectoryToMachineFrame | null {
  const from = machines.find((m) => m.environmentId === row.fromEnv);
  if (!from) return null;
  return {
    type: 'approval-request',
    requestId: row.requestId,
    from: row.fromEnv,
    label: from.label,
    fingerprint: from.fingerprint,
    publicKeyHex: from.publicKeyHex,
    expiresAt: row.expiresAt,
  };
}

/** Drops expired approvals; the deletions are persisted with the event's other effects. */
function pruneApprovals(state: DirectoryState, now: number): ReduceResult {
  const live = state.approvals.filter((r) => r.expiresAt > now);
  if (live.length === state.approvals.length) return { state, effects: [] };
  const effects: DirectoryEffect[] = state.approvals
    .filter((r) => r.expiresAt <= now)
    .map((r) => ({ kind: 'delete-approval', requestId: r.requestId }));
  return { state: { ...state, approvals: live }, effects };
}

function withOnline(online: ReadonlySet<string>, add: string | null, remove: string | null = null): Set<string> {
  const out = new Set(online);
  if (add !== null) out.add(add);
  if (remove !== null) out.delete(remove);
  return out;
}

function replaceRow(machines: readonly MachineRow[], row: MachineRow): MachineRow[] {
  const index = machines.findIndex((m) => m.environmentId === row.environmentId);
  if (index === -1) return [...machines, row];
  return machines.map((m, i) => (i === index ? row : m));
}

/**
 * PAN-5700: why a hello may not register `id`, or null when it may. A device token is minted for
 * one environment (a machine's environment id, or a phone or connector's client id), so it may
 * register only that id. An account Worker that reports the field but no environment ('') means an
 * unbound device: refused. An account Worker that predates the field (null) leaves registration as
 * it was before PAN-5700 (logged as legacy_unbound), so a re-signed-in device still connects. Deploy
 * order therefore does not matter: the binding starts once the account Worker reports environments.
 */
export function registrationRefusal(identity: SocketIdentity, id: string): 'environment_mismatch' | 'unbound_device' | null {
  if (identity.environmentId === '') return 'unbound_device';
  if (identity.environmentId != null) return identity.environmentId === id ? null : 'environment_mismatch';
  return null;
}

function hello(state: DirectoryState, event: Extract<DirectoryEvent, { kind: 'hello' }>, ctx: ReduceContext): ReduceResult {
  const { frame, identity } = event;
  const env = frame.environmentId;
  if (event.registeredAs !== null) {
    return {
      state,
      effects: [
        { kind: 'send', to: 'self', frame: errorFrame('bad_frame', 'hello was already sent on this socket') },
        { kind: 'log', type: 'hello', environmentId: event.registeredAs, outcome: 'repeated' },
      ],
    };
  }

  const existing = state.machines.find((m) => m.environmentId === env);
  const refused = registrationRefusal(identity, env);
  if (refused) {
    return {
      state,
      effects: [
        { kind: 'send', to: 'self', frame: errorFrame('unauthorized', 'this device token is not registered for this machine') },
        { kind: 'close', to: 'self', code: CONNECT_CLOSE_CODES.unauthorized, reason: 'not this machine' },
        { kind: 'log', type: 'hello', environmentId: env, outcome: refused },
      ],
    };
  }

  const effects: DirectoryEffect[] = [];
  // PAN-5700: an account Worker without environment ids leaves the binding off; say so in the log.
  if (identity.environmentId == null) effects.push({ kind: 'log', type: 'hello', environmentId: env, outcome: 'legacy_unbound' });
  const planned: DirectoryState = state.plan === identity.plan ? state : { ...state, plan: identity.plan };
  if (planned !== state) effects.push({ kind: 'put-plan', plan: identity.plan });

  if (!existing && identity.maxDevices !== null && state.machines.length >= identity.maxDevices) {
    effects.push(
      { kind: 'send', to: 'self', frame: errorFrame('machine_limit', FREE_MACHINE_LIMIT_MESSAGE) },
      { kind: 'close', to: 'self', code: CONNECT_CLOSE_CODES.machineLimit, reason: 'machine limit' },
      { kind: 'log', type: 'hello', environmentId: env, outcome: 'machine_limit' },
    );
    return { state: planned, effects };
  }

  const row: MachineRow = {
    environmentId: env,
    label: frame.label,
    publicKeyHex: frame.publicKeyHex,
    fingerprint: event.fingerprint,
    endpoints: frame.endpoints,
    serverVersion: frame.serverVersion,
    deviceId: identity.deviceId,
    registeredAt: existing?.registeredAt ?? ctx.now,
    lastSeenAt: ctx.now,
  };
  const next: DirectoryState = { ...planned, machines: replaceRow(planned.machines, row) };
  const machines = toDirectoryMachines(next.machines, withOnline(ctx.online, env));
  const plan = identity.plan;
  effects.push({ kind: 'put-machine', row });
  if (ctx.online.has(env)) {
    effects.push({ kind: 'close', to: { environmentId: env }, code: CONNECT_CLOSE_CODES.replaced, reason: 'replaced' });
  }
  effects.push(
    { kind: 'register', environmentId: env },
    {
      kind: 'send',
      to: 'self',
      frame: {
        type: 'welcome',
        protocol: CONNECT_PROTOCOL_VERSION,
        plan: wirePlanOf(plan),
        tier: plan,
        maxMachines: identity.maxDevices,
        relayAllowed: planAllowsRelay(plan),
        inboxAllowed: planAllowsInbox(plan),
        relay: relayStatusOf(next.relay, ctx.now, ctx.relayCapBytes),
        machines,
      },
    },
    ...broadcastDirectory(machines),
  );
  for (const approval of next.approvals) {
    if (approval.fromEnv === env || (approval.toEnv !== null && approval.toEnv !== env)) continue;
    const pending = approvalFrame(approval, next.machines);
    if (pending) effects.push({ kind: 'send', to: 'self', frame: pending });
  }
  effects.push({ kind: 'inbox-deliver' }, { kind: 'integration-deliver' });
  // PAN-5022 D-7: every prefs box a phone left for this machine, right after `welcome`.
  effects.push(...heldPrefsSends(next, env));
  effects.push({ kind: 'log', type: 'hello', environmentId: env, outcome: existing ? 'updated' : 'registered' });
  return { state: next, effects };
}

function frame(state: DirectoryState, event: Extract<DirectoryEvent, { kind: 'frame' }>, ctx: ReduceContext): ReduceResult {
  const self = event.registeredAs;
  const { frame: f } = event;
  if (self === null) {
    return {
      state,
      effects: [
        { kind: 'close', to: 'self', code: CONNECT_CLOSE_CODES.unsupportedProtocol, reason: 'hello required' },
        { kind: 'log', type: f.type, environmentId: null, outcome: 'before_hello' },
      ],
    };
  }

  switch (f.type) {
    case 'endpoints': {
      const row = state.machines.find((m) => m.environmentId === self);
      if (!row) return { state, effects: [{ kind: 'log', type: f.type, environmentId: self, outcome: 'unknown_machine' }] };
      const updated: MachineRow = { ...row, endpoints: f.endpoints };
      const next: DirectoryState = { ...state, machines: replaceRow(state.machines, updated) };
      return {
        state: next,
        effects: [
          { kind: 'put-machine', row: updated },
          ...broadcastDirectory(toDirectoryMachines(next.machines, withOnline(ctx.online, self))),
          { kind: 'log', type: f.type, environmentId: self, outcome: 'ok' },
        ],
      };
    }
    case 'forget': {
      // PAN-5888: a machine removes only itself; the account page removes another machine (`remove-machine`).
      if (f.environmentId !== self) {
        return {
          state,
          effects: [
            { kind: 'send', to: 'self', frame: errorFrame('bad_frame', FORGET_SELF_ONLY_MESSAGE) },
            { kind: 'log', type: f.type, environmentId: self, outcome: 'not_self' },
          ],
        };
      }
      if (!state.machines.some((m) => m.environmentId === self)) {
        return { state, effects: [{ kind: 'log', type: f.type, environmentId: self, outcome: 'unknown_machine' }] };
      }
      const dropped = state.approvals.filter((r) => r.fromEnv === self || r.toEnv === self);
      const next: DirectoryState = {
        ...state,
        machines: state.machines.filter((m) => m.environmentId !== self),
        approvals: state.approvals.filter((r) => !dropped.includes(r)),
        activityReports: withoutMachineReports(state, self),
        heldPrefs: withoutMachinePrefs(state, self),
      };
      return {
        state: next,
        effects: [
          { kind: 'delete-machine', environmentId: self },
          ...dropped.map((r) => ({ kind: 'delete-approval', requestId: r.requestId }) as const),
          { kind: 'inbox-forget', environmentId: self },
          { kind: 'integration-forget', environmentId: self },
          ...broadcastDirectory(toDirectoryMachines(next.machines, withOnline(ctx.online, null, self))),
          { kind: 'close', to: { environmentId: self }, code: CONNECT_CLOSE_CODES.forgotten, reason: 'forgotten' },
          { kind: 'close', to: 'self', code: CONNECT_CLOSE_CODES.forgotten, reason: 'forgotten' },
          { kind: 'log', type: f.type, environmentId: self, outcome: 'ok' },
        ],
      };
    }
    case 'signal': {
      const session = { session: f.session };
      const refuse = (code: ConnectErrorCode, message: string, outcome: string): ReduceResult => ({
        state,
        effects: [
          { kind: 'send', to: 'self', frame: errorFrame(code, message, session) },
          { kind: 'log', type: f.type, environmentId: self, outcome },
        ],
      });
      if (f.to === self) return refuse('bad_frame', 'a machine cannot signal itself', 'self');
      if (f.purpose === 'approval' && !approvalBetween(state.approvals, self, f.to)) {
        return refuse('approval_unknown', 'no pending approval between these machines', 'approval_unknown');
      }
      if (ctx.online.has(f.to)) {
        return {
          state,
          effects: [
            {
              kind: 'send',
              to: { environmentId: f.to },
              // `from` is the sender socket's machine, never a field of the frame (D-2356-6).
              frame: { type: 'signal', from: self, session: f.session, purpose: f.purpose, relay: f.relay, data: f.data },
            },
            { kind: 'log', type: f.type, environmentId: self, outcome: 'forwarded' },
          ],
        };
      }
      // A machine answers a phone's link offer (PAN-4829 D-7); approvals never reach a phone.
      if (onlineClientsOf(ctx).has(f.to) && f.purpose === 'link') {
        return {
          state,
          effects: [
            { kind: 'send', to: { clientId: f.to }, frame: { type: 'signal', from: self, session: f.session, purpose: 'link', relay: f.relay, data: f.data } },
            { kind: 'log', type: f.type, environmentId: self, outcome: 'forwarded_client' },
          ],
        };
      }
      return refuse('peer_offline', 'the other machine is offline', 'peer_offline');
    }
    case 'ice-servers':
      return iceServersAnswer(state, f, ctx, { environmentId: self });
    case 'inbox-create':
      if (!planAllowsInbox(state.plan)) {
        return {
          state,
          effects: [
            { kind: 'send', to: 'self', frame: errorFrame('plan_required', INBOX_PLAN_MESSAGE, { requestId: f.requestId }) },
            { kind: 'log', type: f.type, environmentId: self, outcome: 'plan_required' },
          ],
        };
      }
      return { state, effects: [{ kind: 'inbox-create', requestId: f.requestId }, { kind: 'log', type: f.type, environmentId: self, outcome: 'ok' }] };
    case 'inbox-delete':
      return { state, effects: [{ kind: 'inbox-delete', inboxId: f.inboxId }, { kind: 'log', type: f.type, environmentId: self, outcome: 'ok' }] };
    case 'inbox-ack':
      return { state, effects: [{ kind: 'inbox-ack', eventId: f.eventId }, { kind: 'log', type: f.type, environmentId: self, outcome: 'ok' }] };
    case 'inbox-nack':
      return {
        state,
        effects: [
          { kind: 'inbox-nack', eventId: f.eventId, retryAfterSeconds: f.retryAfterSeconds },
          { kind: 'log', type: f.type, environmentId: self, outcome: 'ok' },
        ],
      };
    case 'relay-usage':
      return relayUsageAnswer(state, f.bytes, ctx, { environmentId: self });
    case 'approval-request': {
      const ids = { requestId: f.requestId };
      const refuse = (code: ConnectErrorCode, message: string, outcome: string): ReduceResult => ({
        state,
        effects: [
          { kind: 'send', to: 'self', frame: errorFrame(code, message, ids) },
          { kind: 'log', type: f.type, environmentId: self, outcome },
        ],
      });
      if (f.to === self || state.approvals.some((r) => r.requestId === f.requestId)) {
        return refuse('bad_frame', 'invalid approval request', 'bad_request');
      }
      if (state.approvals.filter((r) => r.fromEnv === self).length >= MAX_PENDING_APPROVALS_PER_MACHINE) {
        return refuse('approval_limit', 'this machine already has a pending approval request', 'approval_limit');
      }
      if (state.approvals.length >= MAX_PENDING_APPROVALS_PER_ACCOUNT) {
        return refuse('approval_limit', 'the account has too many pending approval requests', 'approval_limit');
      }
      const row: ApprovalRow = { requestId: f.requestId, fromEnv: self, toEnv: f.to, createdAt: ctx.now, expiresAt: ctx.now + APPROVAL_TTL_MS };
      const next: DirectoryState = { ...state, approvals: [...state.approvals, row] };
      const pending = approvalFrame(row, next.machines);
      return {
        state: next,
        effects: [
          { kind: 'put-approval', row },
          ...(pending ? [{ kind: 'send', to: f.to === null ? 'others' : { environmentId: f.to }, frame: pending } as const] : []),
          { kind: 'log', type: f.type, environmentId: self, outcome: 'stored' },
        ],
      };
    }
    case 'approval-cancel': {
      const row = state.approvals.find((r) => r.requestId === f.requestId);
      if (!row || (row.fromEnv !== self && row.toEnv !== null && row.toEnv !== self)) {
        return {
          state,
          effects: [
            { kind: 'send', to: 'self', frame: errorFrame('approval_unknown', 'no such pending approval', { requestId: f.requestId }) },
            { kind: 'log', type: f.type, environmentId: self, outcome: 'approval_unknown' },
          ],
        };
      }
      return {
        state: { ...state, approvals: state.approvals.filter((r) => r !== row) },
        effects: [
          { kind: 'delete-approval', requestId: row.requestId },
          { kind: 'send', to: 'others', frame: { type: 'approval-cancel', requestId: row.requestId } },
          { kind: 'log', type: f.type, environmentId: self, outcome: 'cancelled' },
        ],
      };
    }
    case 'push':
      return pushAnswer(state, f, ctx, self);
    case 'push-activity':
      return pushActivityAnswer(state, f, ctx, self);
    case 'integration-install-start':
    case 'integration-list':
    case 'integration-allowlist':
    case 'integration-token':
    case 'integration-chat':
    case 'integration-uninstall':
      return { state, effects: [{ kind: 'integration-request', frame: f }, { kind: 'log', type: f.type, environmentId: self, outcome: 'ok' }] };
    case 'integration-ack':
      return { state, effects: [{ kind: 'integration-ack', eventId: f.eventId }, { kind: 'log', type: f.type, environmentId: self, outcome: 'ok' }] };
    case 'integration-nack':
      return {
        state,
        effects: [
          { kind: 'integration-nack', eventId: f.eventId, retryAfterSeconds: f.retryAfterSeconds },
          { kind: 'log', type: f.type, environmentId: self, outcome: 'ok' },
        ],
      };
    case 'prefs-ack':
      return prefsAckAnswer(state, self, f);
  }
}

export function reduce(state: DirectoryState, event: DirectoryEvent, ctx: ReduceContext): ReduceResult {
  const pruned = pruneApprovals(state, ctx.now);
  const result = reduceLive(pruned.state, event, ctx);
  return pruned.effects.length === 0 ? result : { state: result.state, effects: [...pruned.effects, ...result.effects] };
}

/** `forget` without a calling socket: every other machine and phone hears the new directory, the target closes 4012. */
function removeMachine(state: DirectoryState, event: Extract<DirectoryEvent, { kind: 'remove-machine' }>, ctx: ReduceContext): ReduceResult {
  const target = event.environmentId;
  if (!state.machines.some((m) => m.environmentId === target)) {
    return { state, effects: [{ kind: 'log', type: 'remove-machine', environmentId: target, outcome: 'unknown_machine' }] };
  }
  const dropped = state.approvals.filter((r) => r.fromEnv === target || r.toEnv === target);
  const next: DirectoryState = {
    ...state,
    machines: state.machines.filter((m) => m.environmentId !== target),
    approvals: state.approvals.filter((r) => !dropped.includes(r)),
    activityReports: withoutMachineReports(state, target),
    heldPrefs: withoutMachinePrefs(state, target),
  };
  return {
    state: next,
    effects: [
      { kind: 'delete-machine', environmentId: target },
      ...dropped.map((r) => ({ kind: 'delete-approval', requestId: r.requestId }) as const),
      { kind: 'inbox-forget', environmentId: target },
      { kind: 'integration-forget', environmentId: target },
      ...broadcastDirectory(toDirectoryMachines(next.machines, withOnline(ctx.online, null, target))),
      { kind: 'close', to: { environmentId: target }, code: CONNECT_CLOSE_CODES.forgotten, reason: 'forgotten' },
      { kind: 'log', type: 'remove-machine', environmentId: target, outcome: 'ok' },
    ],
  };
}

function reduceLive(state: DirectoryState, event: DirectoryEvent, ctx: ReduceContext): ReduceResult {
  switch (event.kind) {
    case 'hello':
      return hello(state, event, ctx);
    case 'frame':
      return frame(state, event, ctx);
    case 'bad-frame': {
      const effects: DirectoryEffect[] = [];
      if (event.reason === 'unsupported') {
        effects.push({ kind: 'send', to: 'self', frame: errorFrame('unsupported', 'unsupported directory protocol') });
      } else {
        effects.push({ kind: 'send', to: 'self', frame: errorFrame('bad_frame', 'malformed frame') });
      }
      if (event.registeredAs === null || event.reason === 'unsupported') {
        effects.push({ kind: 'close', to: 'self', code: CONNECT_CLOSE_CODES.unsupportedProtocol, reason: event.reason });
      }
      effects.push({ kind: 'log', type: 'unknown', environmentId: event.registeredAs, outcome: event.reason });
      return { state, effects };
    }
    case 'socket-gone': {
      const row = state.machines.find((m) => m.environmentId === event.registeredAs);
      if (!row) return { state, effects: [] };
      const updated: MachineRow = { ...row, lastSeenAt: ctx.now };
      const next: DirectoryState = { ...state, machines: replaceRow(state.machines, updated) };
      return {
        state: next,
        effects: [
          { kind: 'put-machine', row: updated },
          ...broadcastDirectory(toDirectoryMachines(next.machines, ctx.online)),
          { kind: 'log', type: 'close', environmentId: event.registeredAs, outcome: 'offline' },
        ],
      };
    }
    case 'remove-machine':
      return removeMachine(state, event, ctx);
  }
}
