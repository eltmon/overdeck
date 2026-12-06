/**
 * Dialing a machine and opening a secure channel to it (PAN-4837 FR-7, FR-10, D-7, D-8).
 *
 * The directory socket starts over on every page load (opening a machine reloads the page) and on
 * resume, so a dial waits for a connecting socket before it reports `directory-offline` (PAN-5018).
 * `start()` reports `connecting` at once, so a dial never rejects before at least one connection
 * attempt has actually failed: it waits {@link DIRECTORY_WAIT_MS}, then rejects once
 * `client.failedAttempts >= 1`, re-checked on every later state notification; past
 * {@link DIRECTORY_MAX_WAIT_MS} it rejects regardless (PAN-6156 D-8).
 *
 * Dial policy: direct first (8 s when the relay could take over, else the dialer's 15 s), then
 * through TURN when the directory allows the relay and this month's allowance is not used. The route
 * that worked is remembered per machine until `forgetRoutes()`. Every relayed raw channel is metered.
 * Failures become a {@link ConnectionError} whose message is the exact text the shell shows. Each
 * failed dial and secure open is also logged with its code and route (PAN-5018 FR-1). A handshake
 * that times out or breaks protocol on an open raw channel means the peer connection under it is
 * suspect, so the phone closes that one peer connection, if it is still the current one for the
 * machine, and forgets the route (PAN-5018 FR-3, D-5; PAN-5046 FR-3). Other connections to the
 * machine stay open. A link open that closed without a refusal (PAN-6156 D-3) retries once on a new
 * peer connection, over the same remembered route, before it is reported. Each `openLink` attempt
 * (first or retry) also reports a closed-domain outcome through `onChannelOpen` (PAN-6156 FR-1), and
 * failed and successful secure opens log the peer connection's session id (PAN-6156 FR-2). A
 * message-2 failure (PAN-6220) retries the same way; the identity text appears only when the last of
 * `LINK_OPEN_ATTEMPTS` attempts fails that way. Evicting a peer connection kills every other open on
 * it, so a sibling open whose peer connection another open evicted also retries on a new one.
 */
import { ChannelOpenError, IK_MESSAGE2_BYTES, type MachineDialer, openSecureChannel, RESPONDER_CLOSED_CAUSE, type RtcDuplexWeb, type SecureChannel, type StaticKeyPair } from '@overdeck/anywhere-channel/web';
import type { DirectoryWebClient } from '@overdeck/anywhere-channel/web';
import type { TelemetryChannelIdentityDetail, TelemetryChannelOpenResult } from '@overdeck/contracts';
import { hexToBytes } from '@noble/hashes/utils.js';

import { DEBUG_ERRORS, MIN_PAN_VERSION } from './config';
import type { RelayMeter } from './relayMeter';
import type { PairedMachine } from './types';

export const DIRECT_TIMEOUT_WITH_RELAY_MS = 8_000;
/** How long a dial waits before it may report `directory-offline`, once a connection attempt has failed (PAN-6156 D-8). */
export const DIRECTORY_WAIT_MS = 10_000;
/** The absolute cap on a dial's wait for the directory, whether or not an attempt has failed yet (PAN-6156 D-8). */
export const DIRECTORY_MAX_WAIT_MS = 30_000;

export type ConnectionErrorKind = 'directory-offline' | 'no-path' | 'removed' | 'pairing-refused' | 'identity' | 'outdated' | 'other';

export class ConnectionError extends Error {
  constructor(
    readonly kind: ConnectionErrorKind,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'ConnectionError';
  }
}

export const connectionText = {
  directoryOffline: () => 'Not connected to overdeck.ai.',
  noPath: (label: string) => `No direct path to ${label}. Install Tailscale on it or use the relay plan.`,
  removed: (label: string) => `This phone was removed from ${label}. Pair again.`,
  pairingRefused: (label: string) => `This pairing code expired or was already used. Create a new one on ${label}.`,
  identity: (label: string) => `${label} did not prove the identity in the pairing code. Pair again from its Settings.`,
  outdated: (label: string) => `Update Overdeck on ${label} to use the app (pan ${MIN_PAN_VERSION} or later).`,
  unreachable: (label: string) => `Could not reach ${label} directly or through the relay.`,
  channelFailed: (label: string) => `Could not open a secure channel to ${label}.`,
};

/** What the connection layer needs from the directory: its state and the relay gates. */
export interface ConnectionDirectory {
  readonly client: Pick<DirectoryWebClient, 'state' | 'relayAllowed' | 'onStateChange' | 'failedAttempts'>;
  readonly dialer: MachineDialer;
  relayStopped(): boolean;
}

export interface ConnectionDeps {
  directory: ConnectionDirectory;
  meter: RelayMeter;
  /** Default `openSecureChannel` from `@overdeck/anywhere-channel/web`. */
  openSecureChannel?: typeof openSecureChannel;
  /** Diagnostic lines; never given keys, tokens or SDP. Default `console.warn` with an `[overdeck] ` prefix. */
  log?: (message: string) => void;
  /** Append ` (<code>)` to a failed secure open's text. Default {@link DEBUG_ERRORS}. */
  showErrorCodes?: boolean;
  /** PAN-5100: reports the route a link (not a pairing) successfully opened over. Never thrown from. */
  onLinkOpened?: (environmentId: string, route: Route) => void;
  /** PAN-6156 FR-1: reports one `openLink` attempt's outcome. Dial failures use route `unknown`. Never thrown from. */
  onChannelOpen?: (
    environmentId: string,
    outcome: { result: TelemetryChannelOpenResult; route: Route | 'unknown'; attempt: 'first' | 'retry'; identityDetail: TelemetryChannelIdentityDetail },
  ) => void;
}

type Route = 'direct' | 'relay';

export interface Connection {
  /** A raw data channel to the machine, by the D-7 policy. */
  dialRaw(environmentId: string, label: string, opts?: { signal?: AbortSignal }): Promise<RtcDuplexWeb>;
  /** A link-mode secure channel to a paired machine; resolves with the plaintext stream. */
  openLink(machine: PairedMachine, opts?: { signal?: AbortSignal }): Promise<SecureChannel['stream']>;
  /** A pairing-mode secure channel keyed by an `odp_` code, with the phone's fresh link key. */
  openPairing(environmentId: string, label: string, code: string, localKey: StaticKeyPair, opts?: { signal?: AbortSignal }): Promise<SecureChannel>;
  /** Forget the remembered routes and close every peer connection (FR-13 resume). */
  forgetRoutes(): void;
}

/** The {@link ConnectionError} for a channel that failed to open; `showCode` appends the `ChannelOpenError` code. */
export function channelError(error: unknown, label: string, showCode = false): ConnectionError {
  if (error instanceof ConnectionError) return error;
  const text = (message: string): string => (showCode && error instanceof ChannelOpenError ? `${message} (${error.code})` : message);
  if (error instanceof ChannelOpenError) {
    switch (error.code) {
      case 'unknown-peer':
        return new ConnectionError('removed', text(connectionText.removed(label)), { cause: error });
      case 'pairing-refused':
        return new ConnectionError('pairing-refused', text(connectionText.pairingRefused(label)), { cause: error });
      case 'identity-refused':
        // A bare close (PAN-6156 D-3) is never reported as the identity text, even on the retry's
        // second failure: only a message-2 decrypt failure carries no cause and keeps this text.
        if (error.detail.cause !== RESPONDER_CLOSED_CAUSE) {
          return new ConnectionError('identity', text(connectionText.identity(label)), { cause: error });
        }
        break;
      case 'unsupported':
        return new ConnectionError('outdated', text(connectionText.outdated(label)), { cause: error });
      default:
        break;
    }
  }
  return new ConnectionError('other', text(connectionText.channelFailed(label)), { cause: error });
}

/** PAN-6156: maps a secure-open failure to the closed `channel_open_result` domain (telemetry contract table). */
/** PAN-6220 FR-7: the closed-domain shape of a message-2 failure; `none` for every other outcome. */
export function identityDetailOf(error: unknown): TelemetryChannelIdentityDetail {
  if (!(error instanceof ChannelOpenError) || error.code !== 'identity-refused' || error.detail.cause === RESPONDER_CLOSED_CAUSE) return 'none';
  const bytes = error.detail.messageBytes;
  if (bytes === undefined) return 'none';
  if (bytes < IK_MESSAGE2_BYTES) return 'short';
  if (bytes > IK_MESSAGE2_BYTES) return 'long';
  return 'decrypt';
}

export function channelOpenResultOf(error: unknown): TelemetryChannelOpenResult {
  if (error instanceof ChannelOpenError) {
    switch (error.code) {
      case 'identity-refused':
        return error.detail.cause === RESPONDER_CLOSED_CAUSE ? 'responder_closed' : 'identity';
      case 'unknown-peer':
        return 'removed';
      case 'pairing-refused':
        return 'pairing_refused';
      case 'unsupported':
        return 'outdated';
      case 'timeout':
      case 'protocol':
      case 'unreachable':
      case 'busy':
      case 'aborted':
        return error.code;
      default:
        return 'other';
    }
  }
  if (error instanceof ConnectionError) {
    if (error.kind === 'directory-offline') return 'directory_offline';
    if (error.kind === 'no-path') return 'no_path';
  }
  return 'other';
}

/** A raw channel opened but the handshake got no valid reply: the peer connection under it is suspect (D-5). */
function suspectsPeerConnection(error: unknown): boolean {
  return error instanceof ChannelOpenError && (error.code === 'timeout' || error.code === 'protocol');
}

/** A link-mode bare close (PAN-6156 D-2, D-3): the raw's peer connection is suspect, but the route is not. */
function respondsClosed(error: unknown): boolean {
  return error instanceof ChannelOpenError && error.code === 'identity-refused' && error.detail.cause === RESPONDER_CLOSED_CAUSE;
}

/** PAN-6220: the first open plus one retry on a new peer connection; the one bound on link-open retries. */
export const LINK_OPEN_ATTEMPTS = 2;

/** PAN-6220 FR-8: a link-mode message 2 that did not verify (not a bare close). */
function message2Failed(error: unknown): boolean {
  return error instanceof ChannelOpenError && error.code === 'identity-refused' && error.detail.cause !== RESPONDER_CLOSED_CAUSE;
}

/** PAN-6156 D-3, PAN-6220 D-4: failures that retry on a new peer connection over the same route. */
function retriesOnNewConnection(error: unknown): boolean {
  return respondsClosed(error) || message2Failed(error);
}

/** PAN-6220 FR-9: ` stream <n>` for a raw whose data channel has a numeric stream id, else nothing. */
function streamSuffix(raw: RtcDuplexWeb): string {
  const id = (raw as { streamId?: unknown }).streamId;
  return typeof id === 'number' ? ` stream ${id}` : '';
}

/** The code a log line names: the `ChannelOpenError` code, the `ConnectionError` kind, else the error name. */
function errorCode(error: unknown): string {
  if (error instanceof ChannelOpenError) return error.code;
  if (error instanceof ConnectionError) return error.kind;
  return error instanceof Error ? error.name : typeof error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createConnection({
  directory,
  meter,
  openSecureChannel: open = openSecureChannel,
  log = (message) => console.warn(`[overdeck] ${message}`),
  showErrorCodes = DEBUG_ERRORS,
  onLinkOpened,
  onChannelOpen,
}: ConnectionDeps): Connection {
  /** environment id → whether the route that last worked was the relay. */
  const routes = new Map<string, boolean>();
  /**
   * PAN-6220: peer-connection session id → the `openLink` attempt that evicted it (null: another
   * caller). Evicting destroys every raw on that connection, so a sibling attempt that failed on an
   * evicted session retries on a new one; the evicting attempt itself follows its own error's rule.
   */
  const evictedSessions = new Map<string, object | null>();

  function evictPeer(raw: RtcDuplexWeb, reason: string, by: object | null): void {
    const session = directory.dialer.sessionOf(raw);
    if (session !== null) evictedSessions.set(session, by);
    directory.dialer.evict(raw, reason);
  }

  const relayAvailable = (): boolean => directory.client.relayAllowed && !directory.relayStopped();

  async function dialRelay(environmentId: string, signal: AbortSignal | undefined): Promise<RtcDuplexWeb> {
    const raw = await directory.dialer.dialMachine(environmentId, { relay: true, ...(signal ? { signal } : {}) });
    meter.track(raw);
    routes.set(environmentId, true);
    return raw;
  }

  /**
   * Resolves once the directory socket is online; waits while it is off or connecting (PAN-6156
   * D-8): `refused` rejects at once; past {@link DIRECTORY_WAIT_MS} it rejects once a connection
   * attempt has failed (re-checked on every later state notification, since an attempt that is
   * still in flight at that point is not itself a failure); past {@link DIRECTORY_MAX_WAIT_MS} it
   * rejects regardless.
   */
  function waitOnline(label: string, signal: AbortSignal | undefined): Promise<void> {
    const { client } = directory;
    if (client.state === 'online') return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let waited = false;
      const finish = (error: unknown): void => {
        clearTimeout(waitTimer);
        clearTimeout(maxTimer);
        off();
        signal?.removeEventListener('abort', onAbort);
        if (error === null) resolve();
        else reject(error);
      };
      const offline = (afterMs: number): void => {
        log(`link ${label}: directory not online after ${afterMs} ms (${client.state}, ${client.failedAttempts} failed attempts)`);
        finish(new ConnectionError('directory-offline', connectionText.directoryOffline()));
      };
      const checkAfterWait = (): void => {
        if (waited && client.failedAttempts >= 1) offline(DIRECTORY_WAIT_MS);
      };
      const onAbort = (): void => finish(signal?.reason ?? new DOMException('The dial was aborted', 'AbortError'));
      const waitTimer = setTimeout(() => {
        waited = true;
        checkAfterWait();
      }, DIRECTORY_WAIT_MS);
      const maxTimer = setTimeout(() => offline(DIRECTORY_MAX_WAIT_MS), DIRECTORY_MAX_WAIT_MS);
      const off = client.onStateChange((state) => {
        if (state === 'online') finish(null);
        else if (state === 'refused') {
          log(`link ${label}: directory refused this phone`);
          finish(new ConnectionError('directory-offline', connectionText.directoryOffline()));
        } else {
          checkAfterWait();
        }
      });
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function dialRawWithRoute(environmentId: string, label: string, opts: { signal?: AbortSignal } = {}): Promise<{ raw: RtcDuplexWeb; route: Route }> {
    const signal = opts.signal;
    await waitOnline(label, signal);
    if (routes.get(environmentId) === true && relayAvailable()) {
      try {
        return { raw: await dialRelay(environmentId, signal), route: 'relay' };
      } catch (relayError) {
        log(`link ${label}: relay dial failed: ${errorMessage(relayError)}`);
        routes.delete(environmentId);
      }
    }
    const withRelay = relayAvailable();
    try {
      const raw = await directory.dialer.dialMachine(environmentId, {
        relay: false,
        ...(withRelay ? { timeoutMs: DIRECT_TIMEOUT_WITH_RELAY_MS } : {}),
        ...(signal ? { signal } : {}),
      });
      routes.set(environmentId, false);
      return { raw, route: 'direct' };
    } catch (directError) {
      if (signal?.aborted) throw directError;
      log(`link ${label}: direct dial failed: ${errorMessage(directError)}`);
      if (!relayAvailable()) throw new ConnectionError('no-path', connectionText.noPath(label), { cause: directError });
    }
    try {
      return { raw: await dialRelay(environmentId, signal), route: 'relay' };
    } catch (relayError) {
      if (signal?.aborted) throw relayError;
      log(`link ${label}: relay dial failed: ${errorMessage(relayError)}`);
      throw new ConnectionError('other', connectionText.unreachable(label), { cause: relayError });
    }
  }

  async function dialRaw(environmentId: string, label: string, opts: { signal?: AbortSignal } = {}): Promise<RtcDuplexWeb> {
    return (await dialRawWithRoute(environmentId, label, opts)).raw;
  }

  /** Runs the handshake and rethrows the original error, so a caller can see it before it is mapped. */
  async function secureRaw<T>(
    raw: RtcDuplexWeb,
    environmentId: string,
    label: string,
    route: Route,
    run: () => Promise<T>,
    attemptToken: object | null = null,
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      raw.destroy();
      const s8 = directory.dialer.sessionOf(raw)?.slice(0, 8) ?? 'unknown';
      log(`link ${label}: secure open failed over ${route} session ${s8}${streamSuffix(raw)} (${errorCode(error)}): ${errorMessage(error)}`);
      if (suspectsPeerConnection(error)) {
        routes.delete(environmentId);
        evictPeer(raw, `secure open ${errorCode(error)}`, attemptToken);
      }
      throw error;
    }
  }

  async function secure<T>(raw: RtcDuplexWeb, environmentId: string, label: string, route: Route, run: () => Promise<T>): Promise<T> {
    try {
      return await secureRaw(raw, environmentId, label, route, run);
    } catch (error) {
      throw channelError(error, label, showErrorCodes);
    }
  }

  return {
    dialRaw,
    async openLink(machine, opts = {}) {
      const startedAt = Date.now();
      const lastRawSession: { current: string | null } = { current: null };
      const reportAttempt = (
        result: TelemetryChannelOpenResult,
        route: Route | 'unknown',
        attemptLabel: 'first' | 'retry',
        identityDetail: TelemetryChannelIdentityDetail,
      ): void => {
        try {
          onChannelOpen?.(machine.environmentId, { result, route, attempt: attemptLabel, identityDetail });
        } catch {
          // Telemetry must never break the link.
        }
      };
      const attempt = async (attemptLabel: 'first' | 'retry', token: object): Promise<{ stream: SecureChannel['stream']; route: Route }> => {
        let route: Route | 'unknown' = 'unknown';
        let dialedRaw: RtcDuplexWeb | null = null;
        lastRawSession.current = null;
        try {
          const { raw, route: dialedRoute } = await dialRawWithRoute(machine.environmentId, machine.label, opts);
          dialedRaw = raw;
          route = dialedRoute;
          lastRawSession.current = directory.dialer.sessionOf(raw);
          const localKey = { publicKey: hexToBytes(machine.linkPublicKeyHex), secretKey: hexToBytes(machine.linkSecretKeyHex) };
          const { stream } = await secureRaw(
            raw,
            machine.environmentId,
            machine.label,
            dialedRoute,
            () => open(raw, { mode: 'link', localKey, remoteKeyHex: machine.machineKeyHex, ...(opts.signal ? { signal: opts.signal } : {}) }, machine.label),
            token,
          );
          const s8 = lastRawSession.current?.slice(0, 8) ?? 'unknown';
          log(`link ${machine.label}: secure channel open over ${dialedRoute} session ${s8}${streamSuffix(raw)} after ${Date.now() - startedAt} ms`);
          reportAttempt('ok', dialedRoute, attemptLabel, 'none');
          return { stream, route: dialedRoute };
        } catch (error) {
          // Keep the remembered route (D-3): only the peer connection is suspect.
          if (dialedRaw && retriesOnNewConnection(error)) evictPeer(dialedRaw, respondsClosed(error) ? 'responder closed' : 'message 2 failed', token);
          reportAttempt(channelOpenResultOf(error), route, attemptLabel, identityDetailOf(error));
          throw error;
        }
      };
      /** Why a failed attempt retries on a new peer connection, or null when it is reported now. */
      const retryReason = (error: unknown, token: object): string | null => {
        if (respondsClosed(error)) return 'responder closed before replying';
        if (message2Failed(error)) {
          const bytes = error instanceof ChannelOpenError ? error.detail.messageBytes : undefined;
          return `message 2 failed (${bytes ?? 'unknown'} bytes)`;
        }
        const session = lastRawSession.current;
        if (session !== null && evictedSessions.has(session) && evictedSessions.get(session) !== token) {
          return 'another open closed its peer connection';
        }
        return null;
      };
      const openWithRetry = async (): Promise<{ stream: SecureChannel['stream']; route: Route }> => {
        for (let n = 1; ; n += 1) {
          const token = {};
          try {
            return await attempt(n === 1 ? 'first' : 'retry', token);
          } catch (error) {
            const reason = retryReason(error, token);
            if (reason === null || n >= LINK_OPEN_ATTEMPTS || opts.signal?.aborted) throw channelError(error, machine.label, showErrorCodes);
            const s8 = lastRawSession.current?.slice(0, 8) ?? 'unknown';
            log(`link ${machine.label}: ${reason} (closed session ${s8}); retrying once on a new connection`);
          }
        }
      };
      const opened = await openWithRetry();
      try {
        onLinkOpened?.(machine.environmentId, opened.route);
      } catch {
        // Telemetry must never break the link.
      }
      return opened.stream;
    },
    async openPairing(environmentId, label, code, localKey, opts = {}) {
      const { raw, route } = await dialRawWithRoute(environmentId, label, opts);
      return secure(raw, environmentId, label, route, () =>
        open(raw, { mode: 'pairing', localKey, pairingCode: code, ...(opts.signal ? { signal: opts.signal } : {}) }, label),
      );
    },
    forgetRoutes() {
      routes.clear();
      directory.dialer.close();
    },
  };
}
