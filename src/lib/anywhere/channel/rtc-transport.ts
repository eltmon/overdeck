/**
 * WebRTC transport for the `direct` and `relay` routes (PRD PAN-2356 WI-10, D-2356-11).
 *
 * One werift `RTCPeerConnection` per (peer environment id, relay, purpose). Each `dial` opens a new
 * ordered, reliable data channel labelled `ovdl` on it, because `LinkAgent` pools several channels
 * per machine. The offer, the answer and ICE candidates travel through a `RtcSignalingPort`, which
 * the dashboard builds over the directory socket (WI-11). The responder creates its peer connection
 * on an incoming offer and hands every data channel the initiator opens to `onIncoming`.
 *
 * Only ciphertext crosses a data channel: the secure channel runs on top of it.
 * `relay: true` forces TURN on the initiator (`iceTransportPolicy: 'relay'`), and both ends pass the relay
 * route's list through `relayIceServers` (TLS TURN first, no STUN).
 *
 * An offer on a known, open session from the same peer is an ICE restart (PAN-5046 FR-6): the
 * responder renegotiates the existing peer connection and answers on that session, so its data
 * channels survive the peer's network change. An offer with a new session id still replaces the
 * peer's connection.
 *
 * Trickle candidates for a new offer are held until that offer's peer connection exists. The
 * responder asks the directory for ICE servers before it can register the session, and a phone or
 * connector flushes its candidates in the burst right behind the offer. Dropping that burst left
 * the answerer with no remote candidates (`received 0`) on both the direct and relay routes.
 *
 * Diagnostics (PAN-5018 FR-6): one always-on line per offer received and one for its outcome
 * (`answered`, `dropped: <reason>`, `failed at <step>: <message>`), `ice restart from <peer>` for a
 * same-session offer, plus each peer connection's `connected`, `failed` and `closed`. Dropped
 * candidates and answers go to the debug log. Ids are cut to 8 characters; SDP and candidate text are
 * never logged (NFR-1).
 */
import { randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { ChannelOpenError } from '@overdeck/anywhere-channel';
import type { SignalData } from '@overdeck/contracts';
import { RTCPeerConnection, type RTCDataChannel } from 'werift';

import { anywhereDebug, shortId } from '../debug-log.js';
import { relayIceServers, turnUrlRank, type RTCIceServerLike } from './relay-ice-servers.js';
import { RtcDuplex } from './rtc-duplex.js';

export type { RTCIceServerLike } from './relay-ice-servers.js';

export const RTC_DATA_CHANNEL_LABEL = 'ovdl';

export type RtcPurpose = 'link' | 'approval';

export interface RtcSignalingPort {
  send(to: string, session: string, purpose: RtcPurpose, relay: boolean, data: SignalData): void;
  onSignal(handler: (from: string, session: string, purpose: RtcPurpose, relay: boolean, data: SignalData) => void): () => void;
  iceServers(relay: boolean): Promise<RTCIceServerLike[]>;
}

export type IncomingRtcChannel = (raw: Duplex, purpose: RtcPurpose, from: string, relay: boolean) => void;

export interface RtcTransportLogs {
  /** Always-on lines. Default `console.warn` with an `[anywhere] ` prefix. */
  log?: (message: string) => void;
  /** Lines printed only with OVERDECK_ANYWHERE_DEBUG=1. Default `anywhereDebug`. */
  debug?: (message: string) => void;
}

/** The step of handling a signal frame that failed, for the `failed at <step>` line. */
type SignalStep = 'ice-servers' | 'peer-connection' | 'remote-description' | 'answer';

export type RtcRoute = 'direct' | 'relay';

export function routeOf(relay: boolean): RtcRoute {
  return relay ? 'relay' : 'direct';
}

export class RtcDialAbortedError extends Error {
  constructor(readonly route: RtcRoute = 'direct') {
    super(`${route} connection aborted`);
    this.name = 'AbortError';
  }
}

/** Prefixes `<route> connection: ` once, keeping a `ChannelOpenError`'s code and detail. */
function withRoute(route: RtcRoute, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith(`${route} connection`)) return error as Error;
  if (error instanceof ChannelOpenError) return new ChannelOpenError(error.code, `${route} connection: ${message}`, error.detail);
  return new Error(`${route} connection: ${message}`, { cause: error });
}

export type CandidateKind = 'host' | 'srflx' | 'prflx' | 'relay' | 'other';

/** The `typ` of one candidate string; never logs or returns the text. */
export function candidateKind(candidate: string): CandidateKind {
  const kind = / typ (host|srflx|prflx|relay)(?:\s|$)/.exec(candidate)?.[1];
  return (kind as CandidateKind | undefined) ?? 'other';
}

/** Distinct candidates by kind (deduplicated by text without a leading `a=`). */
export class CandidateTally {
  private readonly seen = new Set<string>();
  readonly counts: Record<CandidateKind, number> = { host: 0, srflx: 0, prflx: 0, relay: 0, other: 0 };

  add(candidate: string | undefined | null): void {
    const key = (candidate ?? '').trim().replace(/^a=/, '');
    if (!key || this.seen.has(key)) return;
    this.seen.add(key);
    this.counts[candidateKind(key)] += 1;
  }

  addSdp(sdp: string): void {
    for (const line of sdp.split(/\r?\n/)) if (line.startsWith('a=candidate:')) this.add(line);
  }

  get total(): number {
    return this.seen.size;
  }

  /** `3 (host 2, srflx 0, relay 1)`. */
  format(): string {
    const { host, srflx, relay } = this.counts;
    return `${this.total} (host ${host}, srflx ${srflx}, relay ${relay})`;
  }
}

export const NO_RELAY_CANDIDATE_CAUSE = 'no-relay-candidate';

/** The relay leg gathered no TURN relay candidate (PAN-5242). */
export function isNoRelayCandidate(error: unknown): boolean {
  return error instanceof ChannelOpenError && error.detail.cause === NO_RELAY_CANDIDATE_CAUSE;
}

/** The first TURN URL in an ICE list: the one werift uses after `relayIceServers` ordering. */
export function firstTurnUrl(servers: readonly RTCIceServerLike[]): string | null {
  for (const server of servers) {
    for (const url of Array.isArray(server.urls) ? server.urls : [server.urls]) {
      if (turnUrlRank(url) !== null) return url;
    }
  }
  return null;
}

type RemoteCandidate = NonNullable<SignalData['candidate']>;

/** At most this many trickle candidates are held per offer still waiting on ICE servers; later ones are dropped. */
export const MAX_EARLY_CANDIDATES = 64;

/** Trickle candidates for an offer that has arrived but whose peer connection does not exist yet. */
interface EarlyRemote {
  readonly from: string;
  readonly candidates: RemoteCandidate[];
}

interface PeerEntry {
  readonly key: string;
  readonly peer: string;
  readonly session: string;
  readonly purpose: RtcPurpose;
  readonly relay: boolean;
  readonly pc: RTCPeerConnection;
  /** PAN-6156 FR-4: `Date.now()` when this entry was registered, for the replace log's age. */
  readonly createdAt: number;
  /** Candidates that arrived before the remote description. */
  readonly pendingRemote: SignalData['candidate'][];
  /** Our own candidates gathered before the offer or answer went out. */
  readonly pendingLocal: SignalData['candidate'][];
  remoteSet: boolean;
  localSent: boolean;
  closed: boolean;
  /** A data channel on this connection has opened at least once. */
  everOpen: boolean;
  readonly gathered: CandidateTally;
  readonly received: CandidateTally;
}

function entryKey(peer: string, relay: boolean, purpose: RtcPurpose): string {
  return `${peer}|${relay ? 'relay' : 'direct'}|${purpose}`;
}

export class RtcTransport {
  private readonly byKey = new Map<string, PeerEntry>();
  private readonly bySession = new Map<string, PeerEntry>();
  /**
   * Candidates that arrive while `accept` is still waiting on ICE servers. The session is not in
   * `bySession` until the peer connection is constructed, so without this map those frames match
   * no session and are dropped.
   */
  private readonly earlyRemote = new Map<string, EarlyRemote>();
  /** Peer connections being created, so concurrent dials to one peer share one connection. */
  private readonly creating = new Map<string, Promise<{ entry: PeerEntry; channel: RTCDataChannel }>>();
  private readonly unsubscribe: () => void;
  private readonly log: (message: string) => void;
  private readonly debug: (message: string) => void;

  constructor(
    private readonly port: RtcSignalingPort,
    private readonly onIncoming: IncomingRtcChannel,
    logs: RtcTransportLogs = {},
  ) {
    this.log = logs.log ?? ((message) => console.warn(`[anywhere] ${message}`));
    this.debug = logs.debug ?? ((message) => anywhereDebug(message));
    this.unsubscribe = port.onSignal((from, session, purpose, relay, data) => {
      void this.onSignal(from, session, purpose, relay, data);
    });
  }

  /** Live peer connections, for tests and diagnostics. */
  peerConnectionCount(): number {
    return [...this.byKey.values()].filter((e) => !e.closed).length;
  }

  async dial(peerEnvironmentId: string, opts: { relay: boolean; purpose: RtcPurpose; signal: AbortSignal }): Promise<Duplex> {
    if (opts.signal.aborted) throw new RtcDialAbortedError(routeOf(opts.relay));
    const key = entryKey(peerEnvironmentId, opts.relay, opts.purpose);
    let entry = this.byKey.get(key);
    if (entry && (entry.closed || ['failed', 'closed', 'disconnected'].includes(entry.pc.connectionState))) {
      this.closeEntry(entry);
      entry = undefined;
    }
    if (!entry) {
      const pending = this.creating.get(key);
      if (pending) {
        entry = (await pending).entry;
      } else {
        const created = this.create(key, peerEnvironmentId, opts.relay, opts.purpose);
        this.creating.set(key, created);
        let first: { entry: PeerEntry; channel: RTCDataChannel };
        try {
          first = await created;
        } finally {
          this.creating.delete(key);
        }
        return this.awaitOpen(first.entry, first.channel, opts.signal, true);
      }
    }
    if (opts.signal.aborted) throw new RtcDialAbortedError(routeOf(opts.relay));
    return this.awaitOpen(entry, entry.pc.createDataChannel(RTC_DATA_CHANNEL_LABEL, { ordered: true }), opts.signal, false);
  }

  /** The relay route's list is reordered for werift's one-TURN-URL rule (PAN-4862). */
  private async peerIceServers(relay: boolean): Promise<RTCIceServerLike[]> {
    const servers = await this.port.iceServers(relay);
    return relay ? relayIceServers(servers) : servers;
  }

  /** Initiator: a new peer connection, its first data channel and the offer. */
  private async create(key: string, peer: string, relay: boolean, purpose: RtcPurpose): Promise<{ entry: PeerEntry; channel: RTCDataChannel }> {
    try {
      const iceServers = await this.peerIceServers(relay);
      const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: relay ? 'relay' : 'all' });
      const entry = this.register(pc, key, peer, randomBytes(16).toString('hex'), purpose, relay);
      // The first channel must exist before the offer so the SDP carries the SCTP section.
      const channel = pc.createDataChannel(RTC_DATA_CHANNEL_LABEL, { ordered: true });
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
      } catch (error) {
        this.closeEntry(entry);
        throw error;
      }
      this.log(`rtc session ${shortId(entry.session)} offer to ${shortId(peer)} (${routeOf(relay)}): gathered ${entry.gathered.format()}`);
      const turnUrl = relay ? firstTurnUrl(iceServers) : null;
      if (turnUrl !== null && entry.gathered.counts.relay === 0) {
        this.closeEntry(entry);
        throw new ChannelOpenError(
          'unreachable',
          `relay connection: gathered no TURN relay candidate from ${turnUrl}; the TURN server could not be reached from this host or refused the allocation`,
          { cause: NO_RELAY_CANDIDATE_CAUSE },
        );
      }
      this.sendLocalDescription(entry, 'offer');
      return { entry, channel };
    } catch (error) {
      throw withRoute(routeOf(relay), error);
    }
  }

  /** Fails the connection behind one signalling session (the directory said the peer is offline). */
  abortSession(session: string): void {
    const entry = this.bySession.get(session);
    if (entry) this.closeEntry(entry);
  }

  /** Closes the peer connections to one machine, or all of them. */
  close(peerEnvironmentId?: string): void {
    for (const entry of [...this.byKey.values()]) {
      if (peerEnvironmentId === undefined || entry.peer === peerEnvironmentId) this.closeEntry(entry);
    }
    if (peerEnvironmentId === undefined) this.unsubscribe();
  }

  private register(pc: RTCPeerConnection, key: string, peer: string, session: string, purpose: RtcPurpose, relay: boolean): PeerEntry {
    const entry: PeerEntry = {
      key,
      peer,
      session,
      purpose,
      relay,
      pc,
      createdAt: Date.now(),
      pendingRemote: [],
      pendingLocal: [],
      remoteSet: false,
      localSent: false,
      closed: false,
      everOpen: false,
      gathered: new CandidateTally(),
      received: new CandidateTally(),
    };
    this.byKey.set(key, entry);
    this.bySession.set(session, entry);
    pc.onIceCandidate.subscribe((candidate) => {
      if (!candidate || entry.closed) return;
      const json = candidate.toJSON();
      entry.gathered.add(json.candidate);
      const out: NonNullable<SignalData['candidate']> = {
        candidate: json.candidate,
        sdpMid: json.sdpMid ?? null,
        sdpMLineIndex: json.sdpMLineIndex ?? null,
      };
      if (entry.localSent) this.port.send(peer, session, purpose, relay, { candidate: out });
      else entry.pendingLocal.push(out);
    });
    pc.connectionStateChange.subscribe((state) => {
      if (state === 'connected' || state === 'failed' || state === 'closed') {
        this.log(
          `rtc session ${shortId(session)} ${shortId(peer)} ${state} (${routeOf(relay)}; gathered ${entry.gathered.format()}, received ${entry.received.format()})`,
        );
      }
      if (state === 'failed' || state === 'closed') this.closeEntry(entry);
    });
    // Either side may open data channels on a connected peer connection (dial reuses whichever
    // connection exists for the peer), so both the initiator and the responder accept them.
    pc.onDataChannel.subscribe((channel) => {
      const deliver = () => {
        entry.everOpen = true;
        this.onIncoming(new RtcDuplex(channel, peer, session), purpose, peer, relay);
      };
      if (channel.readyState === 'open') deliver();
      else {
        const { unSubscribe } = channel.stateChanged.subscribe((state) => {
          if (state !== 'open') return;
          unSubscribe();
          deliver();
        });
      }
    });
    return entry;
  }

  private sendLocalDescription(entry: PeerEntry, type: 'offer' | 'answer'): void {
    const description = entry.pc.localDescription;
    if (!description) return;
    this.port.send(entry.peer, entry.session, entry.purpose, entry.relay, { sdp: { type, sdp: description.sdp } });
    entry.localSent = true;
    for (const candidate of entry.pendingLocal.splice(0)) {
      this.port.send(entry.peer, entry.session, entry.purpose, entry.relay, { candidate });
    }
  }

  private async addRemoteCandidate(entry: PeerEntry, candidate: SignalData['candidate']): Promise<void> {
    if (!candidate) return;
    entry.received.add(candidate.candidate);
    if (!entry.remoteSet) {
      entry.pendingRemote.push(candidate);
      return;
    }
    try {
      await entry.pc.addIceCandidate({
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid ?? undefined,
        sdpMLineIndex: candidate.sdpMLineIndex ?? undefined,
      });
    } catch {
      // A malformed or stale candidate; ICE carries on with the others.
    }
  }

  /**
   * Move candidates held during the ICE-server wait onto the entry. Called synchronously after
   * `register`, before the next await, so a candidate frame cannot land in the gap.
   */
  private claimEarly(session: string, entry: PeerEntry): void {
    const early = this.earlyRemote.get(session);
    if (!early || early.from !== entry.peer) return;
    this.earlyRemote.delete(session);
    for (const candidate of early.candidates) {
      entry.received.add(candidate.candidate);
      entry.pendingRemote.push(candidate);
    }
  }

  private async setRemote(entry: PeerEntry, type: 'offer' | 'answer', sdp: string): Promise<void> {
    entry.received.addSdp(sdp);
    await entry.pc.setRemoteDescription({ type, sdp });
    entry.remoteSet = true;
    for (const candidate of entry.pendingRemote.splice(0)) await this.addRemoteCandidate(entry, candidate);
  }

  /** A dropped frame: SDP drops are always logged, candidate-only drops only in debug (NFR-2). */
  private dropped(data: SignalData, reason: string): void {
    if (data.sdp) this.log(`rtc ${data.sdp.type} dropped: ${reason}`);
    else this.debug(`rtc candidate dropped: ${reason}`);
  }

  private async onSignal(from: string, session: string, purpose: RtcPurpose, relay: boolean, data: SignalData): Promise<void> {
    const progress: { step: SignalStep } = { step: 'remote-description' };
    try {
      const known = this.bySession.get(session);
      if (known) {
        // A session belongs to one peer; the directory stamps `from`, so a mismatch is a stale id.
        if (known.peer !== from) {
          this.dropped(data, `session ${shortId(session)} belongs to ${shortId(known.peer)}, not ${shortId(from)}`);
          return;
        }
        if (known.closed) {
          this.dropped(data, `session ${shortId(session)} from ${shortId(from)} is closed`);
          return;
        }
        if (data.sdp?.type === 'offer') {
          // An ICE restart (PAN-5046 FR-6): the peer renegotiates the same connection after a network
          // change, so every open data channel survives.
          this.log(`rtc session ${shortId(session)} ice restart from ${shortId(from)}`);
          // werift starts gathering the new ICE generation inside setRemote; hold those candidates until the answer
          // is out, or the phone adds them against its old remote description and drops them.
          known.localSent = false;
          // The phone's new-generation candidates can arrive while the offer is still being applied; queue them
          // until it is, since werift's ICE restart inside setRemote would discard any added before it.
          known.remoteSet = false;
          progress.step = 'remote-description';
          await this.setRemote(known, 'offer', data.sdp.sdp);
          progress.step = 'answer';
          const answer = await known.pc.createAnswer();
          await known.pc.setLocalDescription(answer);
          this.log(
            `rtc session ${shortId(session)} answer to ${shortId(from)} (${routeOf(relay)}): received ${known.received.format()}, gathered ${known.gathered.format()}`,
          );
          this.sendLocalDescription(known, 'answer');
          this.log(`rtc session ${shortId(session)} answered`);
        }
        if (data.sdp?.type === 'answer') {
          if (known.remoteSet) this.debug(`rtc answer dropped: session ${shortId(session)} already has one`);
          else await this.setRemote(known, 'answer', data.sdp.sdp);
        }
        if (data.candidate) await this.addRemoteCandidate(known, data.candidate);
        return;
      }
      const early = this.earlyRemote.get(session);
      if (early) {
        // The offer is in `accept`, still waiting on ICE servers, so the session is not registered yet.
        if (early.from !== from) {
          this.dropped(data, `session ${shortId(session)} belongs to ${shortId(early.from)}, not ${shortId(from)}`);
          return;
        }
        if (data.candidate) {
          if (early.candidates.length < MAX_EARLY_CANDIDATES) early.candidates.push(data.candidate);
          else this.dropped(data, `session ${shortId(session)} already holds ${MAX_EARLY_CANDIDATES} early candidates`);
        }
        if (data.sdp) this.dropped(data, `session ${shortId(session)} from ${shortId(from)} is already being accepted`);
        return;
      }
      if (data.sdp?.type !== 'offer') {
        this.dropped(data, `unknown session ${shortId(session)} from ${shortId(from)}`);
        return;
      }
      // Reserve the session before the ICE-server await. The client's trickle burst follows the
      // offer on the same socket and would otherwise be dropped as an unknown session.
      const bucket: EarlyRemote = { from, candidates: [] };
      if (data.candidate) bucket.candidates.push(data.candidate);
      this.earlyRemote.set(session, bucket);
      this.log(`rtc offer from ${shortId(from)} session ${shortId(session)} (${purpose}, ${relay ? 'relay' : 'direct'})`);
      try {
        await this.accept(from, session, purpose, relay, data.sdp.sdp, progress);
        this.log(`rtc session ${shortId(session)} answered`);
      } finally {
        if (this.earlyRemote.get(session) === bucket) this.earlyRemote.delete(session);
      }
    } catch (error) {
      // First line only, so an error that quotes SDP cannot carry it into the log (NFR-1).
      const message = (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 200);
      this.log(`rtc session ${shortId(session)} from ${shortId(from)} failed at ${progress.step}: ${message}`);
      const entry = this.bySession.get(session);
      if (entry) this.closeEntry(entry);
    }
  }

  /** Responder: a new peer connection for an incoming offer. `progress.step` names the step under way. */
  private async accept(
    from: string,
    session: string,
    purpose: RtcPurpose,
    relay: boolean,
    sdp: string,
    progress: { step: SignalStep },
  ): Promise<void> {
    const key = entryKey(from, relay, purpose);
    const previous = this.byKey.get(key);
    if (previous) {
      const ageSeconds = Math.round((Date.now() - previous.createdAt) / 1000);
      this.log(
        `rtc closing session ${shortId(previous.session)} for ${shortId(from)}: a new offer (session ${shortId(session)}) replaced it (age ${ageSeconds}s, ${previous.pc.connectionState}, channel opened: ${previous.everOpen ? 'yes' : 'no'})`,
      );
      this.closeEntry(previous);
    }
    progress.step = 'ice-servers';
    const iceServers = await this.peerIceServers(relay);
    progress.step = 'peer-connection';
    const pc = new RTCPeerConnection({ iceServers });
    const entry = this.register(pc, key, from, session, purpose, relay);
    // Synchronous: candidates queued during the await above must be on the entry before setRemote yields.
    this.claimEarly(session, entry);
    progress.step = 'remote-description';
    await this.setRemote(entry, 'offer', sdp);
    progress.step = 'answer';
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    this.log(
      `rtc session ${shortId(session)} answer to ${shortId(from)} (${routeOf(relay)}): received ${entry.received.format()}, gathered ${entry.gathered.format()}`,
    );
    this.sendLocalDescription(entry, 'answer');
  }

  /** `ownsEntry`: this dial created the connection, so a failure before any channel opened closes it. */
  private awaitOpen(entry: PeerEntry, channel: RTCDataChannel, signal: AbortSignal, ownsEntry: boolean): Promise<Duplex> {
    const route = routeOf(entry.relay);
    return new Promise<Duplex>((resolve, reject) => {
      let settled = false;
      const subscriptions: Array<{ unSubscribe: () => void }> = [];
      const finish = (error: Error | null): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        for (const s of subscriptions) s.unSubscribe();
        if (error) {
          try {
            channel.close();
          } catch {
            // Never opened.
          }
          if (ownsEntry && !entry.everOpen) this.closeEntry(entry);
          reject(error);
          return;
        }
        entry.everOpen = true;
        resolve(new RtcDuplex(channel, entry.peer, entry.session));
      };
      const onAbort = (): void => finish(new RtcDialAbortedError(route));
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      subscriptions.push(
        channel.stateChanged.subscribe((state) => {
          if (state === 'open') finish(null);
          else if (state === 'closed') finish(new Error(`${route} data channel closed before it opened`));
        }),
        entry.pc.connectionStateChange.subscribe((state) => {
          if (state === 'failed' || state === 'closed') finish(new Error(`${route} connection ${state}`));
        }),
      );
      if (channel.readyState === 'open') finish(null);
    });
  }

  private closeEntry(entry: PeerEntry): void {
    if (entry.closed) return;
    entry.closed = true;
    if (this.byKey.get(entry.key) === entry) this.byKey.delete(entry.key);
    this.bySession.delete(entry.session);
    void entry.pc.close().catch(() => undefined);
  }
}
