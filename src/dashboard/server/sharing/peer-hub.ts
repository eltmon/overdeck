/**
 * The host side of a Shared Sessions share's WebRTC (PRD PAN-4474 WI-6..WI-8). One `PeerHub` per
 * live share, owned by `ShareManager` (`../services/share-host.ts`).
 *
 * Content gate (NFR-4 of the parent PRD, D-12): the hub keeps its own host-admitted set, fed only by
 * the `admit`, `kick` and `revoke` frames this host process sent. A room snapshot can remove an id
 * (the viewer is no longer listed) but never add one. An eligible viewer is in that set and listed
 * as `admitted` and `connected` in the latest snapshot; only eligible viewers get a peer connection.
 * One exception (PAN-4479 D-4): after a dashboard restart, `ShareManager.resume()` seeds the set once
 * from the first snapshot's admitted participants.
 *
 * Signaling (D-13, D-14, D-16): the host always offers. Each peer connection carries the five
 * labeled channels, ordered and reliable, created before the offer. ICE servers come from the share
 * service's `ice-servers` frame; `turn_unavailable` or 5 s without an answer falls back to host
 * candidates only. A peer whose viewer is no longer eligible, or whose connection fails, is closed;
 * the next snapshot that shows the viewer eligible offers a new one.
 *
 * Content (FR-7, FR-8, D-4..D-6): each side's first `control` envelope is a hello. The host sends
 * its hello when `control` opens and sends no content until the viewer's hello negotiates; a failed
 * negotiation answers with a `control` error and nothing else. A negotiated peer's `conversation`
 * channel carries the bridge's `history`, then `append` and `update`. The hub reads inbound messages
 * on `control` and `drafts` only, reassembled with the 64 Ki inbound cap; `terminal` carries host
 * output only.
 *
 * Drafts (PRD PAN-4476 FR-1, FR-2, D-5): a negotiated viewer's `drafts` envelope `{ text }` updates
 * that viewer's draft in the DraftBoard, with the author fields taken from the peer and the snapshot,
 * never from the payload. The board's throttled relays go to every other peer whose `drafts` channel
 * and hello are both ready; such a peer first gets the current drafts (minus its own). A viewer who
 * leaves the snapshot's admitted set loses their draft.
 *
 * Prompts (FR-5..FR-10, D-1, D-10): a `control` `submit` from a negotiated, eligible viewer whose
 * snapshot entry is `contributor` goes to the approval gate (`deps.gate`, PAN-7885); anyone else is
 * answered `rejected not_contributor`. The gate passes only the data owner, who can be a viewer from a
 * second machine: that prompt goes into the share's SubmitQueue at once. Every other one waits for the
 * owner, and `enqueueApproved` queues it after the yes. Its writer gets a `prompt-status` at each change.
 * When the gate fails, the prompt is rejected. Controller sends from ShareManager are the owner's own and
 * use the queue directly. Each contributor submit is acknowledged `queued`, then `sent` or `rejected`; a
 * snapshot that removes the grant drops the author's queued items as `grant_revoked`. Right before a
 * delivery the bridge is told whom to credit, and presence carries the queue's `agentWorking` and `queued`.
 *
 * Terminal (PAN-4477): a negotiated viewer turns its read-only terminal view on and off with a
 * `terminal-watch` control payload. While the watch is on, its `terminal` channel carries the
 * terminal bridge's `snapshot`, `output`, `size` and `unavailable` payloads. Read-only is
 * structural: the hub subscribes to no inbound message on `terminal`.
 *
 * Presence (FR-9, D-17, D-18): a negotiated peer's `presence` channel carries the roster (data owner
 * first), the controller and the stream when it opens, and again after every snapshot that changes
 * them. The block list and `connected` never cross the wire.
 *
 * Control (PRD PAN-4478 FR-2..FR-10, D-2, D-3): the hub keeps the host's own controller appointment,
 * changed only by a `set-controller` this host sent. The effective controller is the appointed viewer
 * once the snapshot confirms it, and the data owner otherwise; presence carries the effective
 * controller, never the raw snapshot value. After a hello negotiates, the host sends the peer its own
 * `identity`. A negotiated, eligible viewer that is the effective controller may send `command` (a
 * share command, checked by `controlRefusal` and relayed as a host frame) and `controller-send` (a
 * prompt that goes to the same gate, credited to that viewer); each is answered with a `command-ack`.
 *
 * Timelapse (PAN-6708): a timelapse share sends `deps.timelapse` payloads on the sixth channel,
 * `timelapse`, once a peer's hello negotiated (a RangeError sends `unavailable too_large`). It is
 * read-only (D14): `submit` is answered `not_contributor`, `controller-send` `invalid_command`, and
 * drafts, the conversation bridge and the terminal are never used. Share commands still work.
 *
 * Plain async class with injected seams (slice 2's D-8). Nothing here logs signaling data, ICE
 * credentials or content.
 */
import {
  SHARED_CHANNELS,
  SHARED_SCOPE_KINDS,
  SHARED_WIRE_VERSION,
  SHARE_MAX_INBOUND_ENVELOPE_CHARS,
  SharedChannelReader,
  negotiateHello,
  sharedPromptRefusal,
  shareScopeId,
  type ControlPayload,
  type ConversationPayload,
  type DraftPayload,
  type SendSharePromptRequest,
  type HostFrame,
  type IceServer,
  type PresencePayload,
  type RoomParticipant,
  type RoomSnapshot,
  type ShareDraftView,
  type ShareIdentity,
  type ShareQueueView,
  type ShareScope,
  type SharedSubmitReason,
  type SharedCommandRefusal,
  type SharedChannel,
  type SharedHello,
  type SignalData,
  type TerminalPayload,
  type TimelapseSharePayload,
} from '@overdeck/contracts';
import { RTCPeerConnection } from 'werift';

import { ChannelWriter, type WritableDataChannel } from './channel-writer.js';
import { ControllerState, controlRefusal, readControllerCommand } from './controller.js';
import {
  ConversationBridge,
  conversationLabel,
  productionBridgeDeps,
  type ConversationSink,
} from './conversation-bridge.js';
import { DraftBoard } from './draft-board.js';
import { presenceOf } from './presence.js';
import { deliveredText, productionSubmitQueueDeps, SubmitQueue, type QueuedPrompt, type SubmitQueueDeps } from './submit-queue.js';
import { TerminalBridge, productionTerminalBridgeDeps, type TerminalSink } from './terminal-bridge.js';

export const ICE_SERVERS_TIMEOUT_MS = 5_000;
export const ICE_SERVERS_CACHE_MS = 50 * 60_000;
/** A contributor submit's client id (D-12). */
const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type ControllerSendResult =
  | { ok: true; position: number }
  | { ok: false; reason: 'invalid_prompt' | 'too_long' | 'queue_full' };

/** A prompt of a guest, as the hub hands it to the approval gate (PAN-7885). */
export interface GuestPromptInput {
  readonly clientId: string;
  readonly source: 'contributor' | 'controller';
  /** Who pressed Send. */
  readonly writer: ShareIdentity;
  /** The suggestion that a controller sent, as it was then. */
  readonly draft: (ShareIdentity & { readonly text: string }) | null;
}

export type PromptStatus = Extract<ControlPayload, { kind: 'prompt-status' }>;

/** What the hub needs from ShareManager. `sendFrame` returns false when the host socket cannot send. */
export interface PeerHubContext {
  readonly shortCode: string;
  readonly scope: ShareScope;
  sendFrame(frame: HostFrame): boolean;
}

/** The part of a werift RTCPeerConnection the hub uses; tests supply a fake. */
export interface HubPeerConnection {
  createDataChannel(label: string, options: { ordered: boolean }): HubDataChannel;
  createOffer(): Promise<{ type: string; sdp: string }>;
  setLocalDescription(description: { type: string; sdp: string }): Promise<unknown>;
  setRemoteDescription(description: { type: 'answer'; sdp: string }): Promise<unknown>;
  addIceCandidate(candidate: { candidate: string; sdpMid?: string; sdpMLineIndex?: number }): Promise<unknown>;
  readonly localDescription?: { sdp: string } | null;
  readonly onIceCandidate: {
    subscribe(
      listener: (
        candidate: { toJSON(): { candidate?: string; sdpMid?: string | null; sdpMLineIndex?: number | null } } | undefined,
      ) => void,
    ): unknown;
  };
  readonly connectionStateChange: { subscribe(listener: (state: string) => void): unknown };
  close(): Promise<unknown>;
}

export interface HubDataChannel extends WritableDataChannel {
  readonly label: string;
  readonly onMessage: { subscribe(listener: (data: string | Buffer) => void): unknown };
  readonly stateChanged: { subscribe(listener: (state: string) => void): unknown };
  close(): void;
}

/** The hub surface ShareManager calls (D-12, D-15). */
export interface HostHub {
  admit(githubId: number): void;
  remove(githubId: number): void;
  onSnapshot(snapshot: RoomSnapshot): void;
  onSignal(githubId: number, data: SignalData): void;
  onIceServers(iceServers: readonly IceServer[]): void;
  onIceServersUnavailable(): void;
  /** The viewers' current drafts, oldest started first (PAN-4476). */
  draftsView(): ShareDraftView[];
  queueView(): ShareQueueView;
  /** Queues a controller send; `draftGithubId` credits and clears that viewer's draft (D-1). */
  sendFromController(input: SendSharePromptRequest, controller: ShareIdentity | null): ControllerSendResult;
  /** Whether this guest may still send prompts this way; null while no snapshot says it (PAN-7885). */
  standingOf(githubId: number, source: GuestPromptInput['source']): boolean | null;
  /** Queues a prompt that the data owner approved. `note` goes in front of its text; `onFailed` hears a later failure. */
  enqueueApproved(prompt: GuestPromptInput, text: string, note: string | null, onFailed?: (reason: SharedSubmitReason) => void): ControllerSendResult;
  /** Tells the writer what became of a prompt; nothing when they are not connected. */
  tellWriter(prompt: GuestPromptInput, status: Omit<PromptStatus, 'kind' | 'clientId'>): void;
  /** The host's effective controller (D-2); null before the first snapshot. */
  controllerGithubId(): number | null;
  isHostAdmitted(githubId: number): boolean;
  /** Records a set-controller this host sent (FR-2). */
  appoint(githubId: number): void;
  close(): void;
}

export interface PeerHubDeps {
  createPeerConnection(config: {
    iceServers: Array<{ urls: string[]; username?: string; credential?: string }>;
  }): HubPeerConnection;
  bridge: {
    attach(sink: ConversationSink): Promise<() => void>;
    expectAuthor(text: string, author: { login: string; avatarUrl: string }): () => void;
    close(): void;
  };
  queue: SubmitQueueDeps;
  /**
   * The approval gate (PAN-7885). `passed`: the data owner wrote it. `refused`: too many wait, or the share ended.
   * `holds` says whether the share is still there. Required, because without it every prompt would go on.
   */
  gate: {
    admit(prompt: GuestPromptInput, text: string, owner: ShareIdentity, holds: () => boolean): Promise<'passed' | 'waits' | 'refused'>;
    /** What this guest may read about their prompts in this share: all that wait, and the last one that ended. */
    statuses(githubId: number): readonly Omit<PromptStatus, 'kind'>[];
  };
  terminal: { attach(sink: TerminalSink): Promise<() => void>; close(): void };
  /** The timelapse source of a timelapse share (PAN-6708); a conversation share has none. */
  timelapse?: { attach(sink: TimelapseSink): Promise<() => void>; close(): void };
  streamLabel(): Promise<string>;
  now(): number;
}

/** Where a timelapse source sends its payloads for one peer (PAN-6708). */
export interface TimelapseSink {
  send(payload: TimelapseSharePayload): void;
}

type Candidate = NonNullable<SignalData['candidate']>;

interface PeerEntry {
  readonly githubId: number;
  /** Null while ICE servers are being fetched. */
  pc: HubPeerConnection | null;
  readonly channels: Map<SharedChannel, HubDataChannel>;
  readonly writers: Map<SharedChannel, ChannelWriter>;
  readonly open: Set<SharedChannel>;
  readonly seq: Map<SharedChannel, number>;
  readonly pendingLocal: Candidate[];
  readonly pendingRemote: Candidate[];
  /** Reassembles inbound `control` messages (inbound cap, NFR-3). */
  readonly reader: SharedChannelReader;
  /** Reassembles inbound `drafts` messages (inbound cap, NFR-3). */
  readonly draftReader: SharedChannelReader;
  /** The current drafts were sent; later relays follow. */
  draftsSynced: boolean;
  /** Client ids this peer has sent; a repeat is ignored while the prompt waits for the owner or in the queue (D-12). */
  readonly pendingAcks: Set<string>;
  localSent: boolean;
  remoteSet: boolean;
  helloState: 'waiting' | 'negotiated' | 'failed';
  detachConversation: (() => void) | null;
  conversationAttached: boolean;
  /** The viewer's terminal watch (D-8); `terminalGeneration` invalidates payloads of an earlier watch. */
  terminalWatch: boolean;
  terminalGeneration: number;
  detachTerminal: (() => void) | null;
  timelapseAttached: boolean;
  detachTimelapse: (() => void) | null;
  /** The presence JSON last sent to this peer; an unchanged roster is not sent again. */
  presenceSent: string | null;
  closed: boolean;
}

interface PendingIce {
  readonly promise: Promise<readonly IceServer[]>;
  readonly resolve: (servers: readonly IceServer[]) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class PeerHub implements HostHub {
  private readonly hostAdmitted = new Set<number>();
  private readonly controller = new ControllerState();
  private readonly peers = new Map<number, PeerEntry>();
  private snapshot: RoomSnapshot | null = null;
  private closed = false;
  private iceCache: { servers: readonly IceServer[]; fetchedAt: number } | null = null;
  private pendingIce: PendingIce | null = null;
  private readonly label: Promise<string>;
  /** The resolved label; every peer awaits it before its channels exist. */
  private labelValue: string | null = null;
  private readonly hostHello: SharedHello;
  private readonly drafts: DraftBoard;
  private readonly queue: SubmitQueue;
  private queueStatus = { agentWorking: false, queued: 0 };
  /** A timelapse share is read-only: no prompts, drafts, conversation or terminal (PAN-6708 D14). */
  private readonly readOnly: boolean;

  constructor(
    private readonly ctx: PeerHubContext,
    private readonly deps: PeerHubDeps,
  ) {
    this.label = deps.streamLabel().catch(() => shareScopeId(ctx.scope));
    this.hostHello = { v: SHARED_WIRE_VERSION, scopeKinds: SHARED_SCOPE_KINDS, scope: ctx.scope };
    this.readOnly = ctx.scope.kind === 'timelapse';
    this.drafts = new DraftBoard({ now: () => deps.now(), onRelay: (payload) => this.relayDraft(payload) });
    this.queue = new SubmitQueue(deps.queue, {
      onDelivering: (item) =>
        item.author ? deps.bridge.expectAuthor(deliveredText(item), { login: item.author.login, avatarUrl: item.author.avatarUrl }) : () => undefined,
      onOutcome: (item, outcome) => this.onOutcome(item, outcome),
      onStatus: (status) => {
        this.queueStatus = status;
        for (const entry of [...this.peers.values()]) this.maybeSendPresence(entry);
      },
    });
  }

  /** Live (not closed) peer connections, for tests and diagnostics. */
  peerCount(): number {
    return this.peers.size;
  }

  admit(githubId: number): void {
    if (this.closed) return;
    this.hostAdmitted.add(githubId);
    this.reconcile();
  }

  remove(githubId: number): void {
    if (this.closed) return;
    this.hostAdmitted.delete(githubId);
    const entry = this.peers.get(githubId);
    if (entry) this.closePeer(entry);
  }

  onSnapshot(snapshot: RoomSnapshot): void {
    if (this.closed) return;
    const previous = this.snapshot;
    this.snapshot = snapshot;
    this.controller.onSnapshot(snapshot);
    const listed = new Set(snapshot.participants.map((participant) => participant.githubId));
    for (const githubId of [...this.hostAdmitted]) {
      if (!listed.has(githubId)) this.hostAdmitted.delete(githubId);
    }
    this.reconcile();
    const admitted = new Set(snapshot.participants.filter((p) => p.state === 'admitted').map((p) => p.githubId));
    for (const draft of this.drafts.list()) {
      if (!admitted.has(draft.githubId)) this.drafts.remove(draft.githubId);
    }
    this.dropRevoked(previous, snapshot);
    for (const entry of [...this.peers.values()]) this.maybeSendPresence(entry);
  }

  onSignal(githubId: number, data: SignalData): void {
    if (this.closed) return;
    const entry = this.peers.get(githubId);
    if (!entry || entry.closed || entry.pc === null) return;
    void this.applySignal(entry, entry.pc, data);
  }

  onIceServers(iceServers: readonly IceServer[]): void {
    if (this.closed) return;
    this.iceCache = { servers: iceServers, fetchedAt: this.deps.now() };
    if (this.pendingIce) this.resolveIce(this.pendingIce, iceServers);
  }

  onIceServersUnavailable(): void {
    if (this.closed) return;
    if (this.pendingIce) this.resolveIce(this.pendingIce, []);
  }

  draftsView(): ShareDraftView[] {
    return this.drafts.list();
  }

  queueView(): ShareQueueView {
    return this.queue.view();
  }

  sendFromController(input: SendSharePromptRequest, controller: ShareIdentity | null): ControllerSendResult {
    const draft = input.draftGithubId === undefined ? undefined : this.drafts.list().find((d) => d.githubId === input.draftGithubId);
    const author = draft ? { githubId: draft.githubId, login: draft.login, avatarUrl: draft.avatarUrl } : controller;
    const result = this.queue.enqueue({ clientId: null, source: 'controller', author, text: input.text, note: null });
    if (!result.ok) return result;
    // The draft is cleared only once its send is queued, so a refused send keeps it.
    if (draft) this.clearDraft(draft.githubId);
    return { ok: true, position: result.position };
  }

  standingOf(githubId: number, source: GuestPromptInput['source']): boolean | null {
    if (this.snapshot === null) return null;
    const participant = this.snapshot.participants.find((p) => p.githubId === githubId);
    if (!participant || participant.state !== 'admitted' || !this.hostAdmitted.has(githubId)) return false;
    // A controller who handed control back keeps what they sent before.
    return source === 'controller' || participant.contributor;
  }

  enqueueApproved({ clientId, source, writer, draft }: GuestPromptInput, text: string, note: string | null, onFailed?: (reason: SharedSubmitReason) => void): ControllerSendResult {
    const { githubId, login, avatarUrl } = draft ?? writer;
    const result = this.queue.enqueue({ clientId, source, author: { githubId, login, avatarUrl }, text, note, onFailed });
    if (!result.ok) return result;
    // While the prompt waited, its author may have begun another suggestion.
    if (draft && this.drafts.list().some((d) => d.githubId === draft.githubId && d.text === draft.text)) this.clearDraft(draft.githubId);
    return { ok: true, position: result.position };
  }

  tellWriter({ clientId, source, writer }: GuestPromptInput, { state, text, excerpt }: Omit<PromptStatus, 'kind' | 'clientId'>): void {
    const entry = this.peers.get(writer.githubId);
    if (!entry || entry.helloState !== 'negotiated') return;
    if (state === 'ended') {
      entry.pendingAcks.delete(clientId);
      // A viewer from before PAN-7885 knows only this answer.
      if (source === 'contributor') this.sendAck(entry, { kind: 'submit-ack', clientId, status: 'rejected', reason: 'delivery_refused' });
    }
    this.sendEnvelope(entry, 'control', { kind: 'prompt-status', clientId, state, text, excerpt });
  }

  /** The suggestion was sent as a prompt: it goes, and its author hears it. */
  private clearDraft(githubId: number): void {
    this.drafts.take(githubId);
    const entry = this.peers.get(githubId);
    if (entry) this.sendEnvelope(entry, 'control', { kind: 'draft-sent' });
  }

  controllerGithubId(): number | null {
    return this.controller.current(this.snapshot);
  }

  isHostAdmitted(githubId: number): boolean {
    return this.hostAdmitted.has(githubId);
  }

  appoint(githubId: number): void {
    if (this.closed || this.snapshot === null) return;
    const owner = this.snapshot.dataOwner.githubId;
    this.controller.appoint(githubId, owner);
    // A handoff to a viewer shows once the snapshot confirms it; a reclaim shows at once (D-9).
    if (githubId === owner) for (const entry of [...this.peers.values()]) this.maybeSendPresence(entry);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of [...this.peers.values()]) this.closePeer(entry);
    this.drafts.close();
    this.queue.close();
    this.hostAdmitted.clear();
    if (this.pendingIce) this.resolveIce(this.pendingIce, []);
    this.deps.bridge.close();
    this.deps.terminal.close();
    this.deps.timelapse?.close();
  }

  private reconcile(): void {
    const eligible = new Set<number>();
    for (const participant of this.snapshot?.participants ?? []) {
      if (this.hostAdmitted.has(participant.githubId) && participant.state === 'admitted' && participant.connected) {
        eligible.add(participant.githubId);
      }
    }
    for (const entry of [...this.peers.values()]) {
      if (!eligible.has(entry.githubId)) this.closePeer(entry);
    }
    for (const githubId of eligible) {
      if (!this.peers.has(githubId)) this.startPeer(githubId);
    }
  }

  private startPeer(githubId: number): void {
    const entry: PeerEntry = {
      githubId,
      pc: null,
      channels: new Map(),
      writers: new Map(),
      open: new Set(),
      seq: new Map(),
      pendingLocal: [],
      pendingRemote: [],
      reader: new SharedChannelReader(SHARE_MAX_INBOUND_ENVELOPE_CHARS),
      draftReader: new SharedChannelReader(SHARE_MAX_INBOUND_ENVELOPE_CHARS),
      draftsSynced: false,
      pendingAcks: new Set(),
      localSent: false,
      remoteSet: false,
      helloState: 'waiting',
      detachConversation: null,
      conversationAttached: false,
      terminalWatch: false,
      terminalGeneration: 0,
      detachTerminal: null,
      timelapseAttached: false,
      detachTimelapse: null,
      presenceSent: null,
      closed: false,
    };
    this.peers.set(githubId, entry);
    void this.connect(entry);
  }

  private async connect(entry: PeerEntry): Promise<void> {
    try {
      const [iceServers, label] = await Promise.all([this.iceServers(), this.label]);
      this.labelValue ??= label;
      if (entry.closed) return;
      const pc = this.deps.createPeerConnection({
        iceServers: iceServers.map((server) => ({
          urls: [...server.urls],
          ...(server.username !== undefined ? { username: server.username } : {}),
          ...(server.credential !== undefined ? { credential: server.credential } : {}),
        })),
      });
      entry.pc = pc;
      pc.onIceCandidate.subscribe((candidate) => this.onLocalCandidate(entry, candidate?.toJSON()));
      pc.connectionStateChange.subscribe((state) => {
        if (state === 'failed' || state === 'closed') this.closePeer(entry);
      });
      // Every channel must exist before the offer so the SDP carries the SCTP section.
      for (const label of SHARED_CHANNELS) {
        const channel = pc.createDataChannel(label, { ordered: true });
        entry.channels.set(label, channel);
        channel.stateChanged.subscribe((state) => {
          if (state === 'open') this.onChannelOpen(entry, label);
          else if (state === 'closed') this.closePeer(entry);
        });
        // Inbound messages are read on `control` and `drafts` only. No subscription on `terminal` is
        // what makes the shared terminal read-only (PAN-4477 FR-3); `timelapse` is host → viewer too.
        if (label === 'control') channel.onMessage.subscribe((data) => this.onControlMessage(entry, data));
        else if (label === 'drafts') channel.onMessage.subscribe((data) => this.onDraftMessage(entry, data));
      }
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (entry.closed) return;
      this.sendSignal(entry, { sdp: { type: 'offer', sdp: pc.localDescription?.sdp ?? offer.sdp } });
      if (entry.closed) return;
      entry.localSent = true;
      for (const candidate of entry.pendingLocal.splice(0)) this.sendSignal(entry, { candidate });
    } catch {
      this.closePeer(entry);
    }
  }

  private onLocalCandidate(
    entry: PeerEntry,
    json: { candidate?: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | undefined,
  ): void {
    if (entry.closed || !json?.candidate) return;
    const candidate: Candidate = {
      candidate: json.candidate,
      sdpMid: json.sdpMid ?? null,
      sdpMLineIndex: json.sdpMLineIndex ?? null,
    };
    if (entry.localSent) this.sendSignal(entry, { candidate });
    else entry.pendingLocal.push(candidate);
  }

  private sendSignal(entry: PeerEntry, data: SignalData): void {
    if (entry.closed) return;
    if (!this.ctx.sendFrame({ type: 'signal', githubId: entry.githubId, data })) this.closePeer(entry);
  }

  private async applySignal(entry: PeerEntry, pc: HubPeerConnection, data: SignalData): Promise<void> {
    try {
      // The host always offers (D-14): an inbound offer is ignored.
      if (data.sdp?.type === 'answer' && typeof data.sdp.sdp === 'string' && !entry.remoteSet) {
        await pc.setRemoteDescription({ type: 'answer', sdp: data.sdp.sdp });
        entry.remoteSet = true;
        for (const candidate of entry.pendingRemote.splice(0)) await this.addRemoteCandidate(entry, pc, candidate);
      }
      if (data.candidate && typeof data.candidate.candidate === 'string') {
        await this.addRemoteCandidate(entry, pc, data.candidate);
      }
    } catch {
      this.closePeer(entry);
    }
  }

  private async addRemoteCandidate(entry: PeerEntry, pc: HubPeerConnection, candidate: Candidate): Promise<void> {
    if (entry.closed) return;
    if (!entry.remoteSet) {
      entry.pendingRemote.push(candidate);
      return;
    }
    try {
      await pc.addIceCandidate({
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid ?? undefined,
        sdpMLineIndex: candidate.sdpMLineIndex ?? undefined,
      });
    } catch {
      // A malformed or stale candidate; ICE carries on with the others.
    }
  }

  private iceServers(): Promise<readonly IceServer[]> {
    const cache = this.iceCache;
    if (cache && this.deps.now() - cache.fetchedAt < ICE_SERVERS_CACHE_MS) return Promise.resolve(cache.servers);
    if (this.pendingIce) return this.pendingIce.promise;
    let resolve: (servers: readonly IceServer[]) => void = () => undefined;
    const promise = new Promise<readonly IceServer[]>((settle) => {
      resolve = settle;
    });
    const pending: PendingIce = {
      promise,
      resolve,
      timer: setTimeout(() => this.resolveIce(pending, []), ICE_SERVERS_TIMEOUT_MS),
    };
    this.pendingIce = pending;
    if (!this.ctx.sendFrame({ type: 'ice-servers' })) this.resolveIce(pending, []);
    return promise;
  }

  private resolveIce(pending: PendingIce, servers: readonly IceServer[]): void {
    if (this.pendingIce !== pending) return;
    clearTimeout(pending.timer);
    this.pendingIce = null;
    pending.resolve(servers);
  }

  private onChannelOpen(entry: PeerEntry, label: SharedChannel): void {
    if (entry.closed) return;
    const channel = entry.channels.get(label);
    if (!channel || entry.open.has(label)) return;
    entry.open.add(label);
    entry.writers.set(label, new ChannelWriter(channel, () => this.closePeer(entry)));
    if (label === 'control') this.sendEnvelope(entry, 'control', { kind: 'hello', hello: this.hostHello });
    else if (label === 'conversation') this.maybeAttachConversation(entry);
    else if (label === 'presence') this.maybeSendPresence(entry);
    else if (label === 'drafts') this.maybeSyncDrafts(entry);
    else if (label === 'terminal') this.maybeAttachTerminal(entry);
    else if (label === 'timelapse') this.maybeAttachTimelapse(entry);
  }

  private onControlMessage(entry: PeerEntry, data: string | Buffer): void {
    if (entry.closed || typeof data !== 'string') return;
    const result = entry.reader.read(data);
    if (result.kind !== 'envelope' || result.envelope.ch !== 'control') return;
    const payload = result.envelope.payload as {
      kind?: unknown; hello?: unknown; clientId?: unknown; text?: unknown; watch?: unknown; command?: unknown; draftGithubId?: unknown;
    } | null;
    if (typeof payload !== 'object' || payload === null) return;
    if (payload.kind === 'submit') {
      if (entry.helloState !== 'negotiated') return;
      if (!this.readOnly) void this.onSubmit(entry, payload.clientId, payload.text);
      else if (typeof payload.clientId === 'string' && CLIENT_ID.test(payload.clientId)) {
        this.sendAck(entry, { kind: 'submit-ack', clientId: payload.clientId, status: 'rejected', reason: 'not_contributor' });
      }
      return;
    }
    if (payload.kind === 'terminal-watch') {
      if (this.readOnly || entry.helloState !== 'negotiated' || typeof payload.watch !== 'boolean') return;
      this.setTerminalWatch(entry, payload.watch);
      return;
    }
    if (payload.kind === 'command') {
      if (entry.helloState === 'negotiated') this.onCommand(entry, payload.clientId, payload.command);
      return;
    }
    if (payload.kind === 'controller-send') {
      if (entry.helloState !== 'negotiated') return;
      if (!this.readOnly) void this.onControllerSend(entry, payload.clientId, payload.text, payload.draftGithubId);
      else if (typeof payload.clientId === 'string' && CLIENT_ID.test(payload.clientId)) {
        this.sendCommandAck(entry, payload.clientId, 'invalid_command');
      }
      return;
    }
    if (payload.kind !== 'hello' || entry.helloState !== 'waiting') return;
    const negotiated = negotiateHello(this.hostHello, payload.hello);
    if (negotiated.ok) {
      entry.helloState = 'negotiated';
      this.sendEnvelope(entry, 'control', { kind: 'identity', githubId: entry.githubId });
      if (!this.readOnly) this.sendPromptStatuses(entry);
      if (!this.readOnly) this.queue.setWatching(true);
      this.maybeAttachConversation(entry);
      this.maybeSendPresence(entry);
      this.maybeSyncDrafts(entry);
      this.maybeAttachTimelapse(entry);
    } else {
      entry.helloState = 'failed';
      this.sendEnvelope(entry, 'control', { kind: 'error', code: negotiated.code });
    }
  }

  /** A new connection, also after a restart of this host, tells the guest again what became of their prompts. */
  private sendPromptStatuses(entry: PeerEntry): void {
    try {
      for (const status of this.deps.gate.statuses(entry.githubId)) this.sendEnvelope(entry, 'control', { kind: 'prompt-status', ...status });
    } catch {
      // The share goes on without the list.
    }
  }

  /** Asks the approval gate. Without an answer of the gate the prompt is refused: nothing goes around it. */
  private async ask(prompt: GuestPromptInput, text: string, owner: ShareIdentity): Promise<'passed' | 'waits' | 'refused' | 'failed'> {
    try {
      const answer = await this.deps.gate.admit(prompt, text, owner, () => !this.closed);
      return answer === 'passed' && this.closed ? 'refused' : answer;
    } catch {
      return 'failed';
    }
  }

  private async onSubmit(entry: PeerEntry, clientId: unknown, text: unknown): Promise<void> {
    if (typeof clientId !== 'string' || !CLIENT_ID.test(clientId) || typeof text !== 'string') return;
    if (entry.pendingAcks.has(clientId)) return;
    const participant = this.eligibleParticipant(entry.githubId);
    const reject = (reason: SharedSubmitReason): void => {
      entry.pendingAcks.delete(clientId);
      this.sendAck(entry, { kind: 'submit-ack', clientId, status: 'rejected', reason });
    };
    if (!this.snapshot || !participant || !participant.contributor) return reject('not_contributor');
    const refusal = sharedPromptRefusal(text);
    if (refusal) return reject(refusal);
    const writer = identityOf(participant);
    entry.pendingAcks.add(clientId);
    const answer = await this.ask({ clientId, source: 'contributor', writer, draft: null }, text, this.snapshot.dataOwner);
    if (answer === 'waits') return this.sendAck(entry, { kind: 'submit-ack', clientId, status: 'queued' });
    if (answer !== 'passed') return reject(answer === 'refused' ? 'queue_full' : 'delivery_refused');
    const result = this.queue.enqueue({ clientId, source: 'contributor', author: writer, text, note: null });
    if (result.ok) this.sendAck(entry, { kind: 'submit-ack', clientId, status: 'queued', position: result.position });
    else reject(result.reason);
  }

  /** A viewer-controller's share command (FR-6, FR-8): checked, relayed as a host frame, mirrored, acked. */
  private onCommand(entry: PeerEntry, clientId: unknown, raw: unknown): void {
    if (typeof clientId !== 'string' || !CLIENT_ID.test(clientId)) return;
    const command = readControllerCommand(raw);
    if (!command) return this.sendCommandAck(entry, clientId, 'invalid_command');
    const snapshot = this.snapshot;
    if (snapshot === null || !this.eligibleParticipant(entry.githubId)) return this.sendCommandAck(entry, clientId, 'not_controller');
    const refusal = controlRefusal({
      snapshot,
      controllerGithubId: this.controller.current(snapshot) ?? snapshot.dataOwner.githubId,
      actor: { kind: 'viewer', githubId: entry.githubId },
      command,
      isHostAdmitted: (githubId) => this.hostAdmitted.has(githubId),
    });
    if (refusal) return this.sendCommandAck(entry, clientId, refusal);
    if (!this.ctx.sendFrame(command)) return this.sendCommandAck(entry, clientId, 'not_connected');
    if (command.type === 'admit') this.admit(command.githubId);
    else if (command.type === 'kick' || command.type === 'revoke') this.remove(command.githubId);
    else if (command.type === 'set-controller') this.appoint(command.githubId);
    this.sendCommandAck(entry, clientId, null);
  }

  /** A viewer-controller's prompt (FR-7, D-11): a controller send credited to that viewer, once the gate let it through. */
  private async onControllerSend(entry: PeerEntry, clientId: unknown, text: unknown, draftGithubId: unknown): Promise<void> {
    if (typeof clientId !== 'string' || !CLIENT_ID.test(clientId)) return;
    if (entry.pendingAcks.has(clientId)) return;
    if (typeof text !== 'string') return this.sendCommandAck(entry, clientId, 'invalid_prompt');
    const validDraft = draftGithubId === undefined
      || (typeof draftGithubId === 'number' && Number.isSafeInteger(draftGithubId) && draftGithubId > 0);
    if (!validDraft) return this.sendCommandAck(entry, clientId, 'invalid_command');
    const participant = this.eligibleParticipant(entry.githubId);
    if (!this.snapshot || !participant || this.controller.current(this.snapshot) !== entry.githubId) {
      return this.sendCommandAck(entry, clientId, 'not_controller');
    }
    const refusal = sharedPromptRefusal(text);
    if (refusal) return this.sendCommandAck(entry, clientId, refusal);
    const writer = identityOf(participant);
    const picked = draftGithubId === undefined ? undefined : this.drafts.list().find((d) => d.githubId === draftGithubId);
    const draft = picked ? { ...identityOf(picked), text: picked.text } : null;
    entry.pendingAcks.add(clientId);
    const answer = await this.ask({ clientId, source: 'controller', writer, draft }, text, this.snapshot.dataOwner);
    if (answer === 'waits') return this.sendCommandAck(entry, clientId, null);
    entry.pendingAcks.delete(clientId);
    // `delivery_refused` is no reason of a command-ack, and a viewer drops a reason that it does not know.
    if (answer !== 'passed') return this.sendCommandAck(entry, clientId, answer === 'refused' ? 'queue_full' : 'invalid_command');
    const result = this.sendFromController(draftGithubId === undefined ? { text } : { text, draftGithubId }, writer);
    if (result.ok) this.sendCommandAck(entry, clientId, null, result.position);
    else this.sendCommandAck(entry, clientId, result.reason);
  }

  /** The snapshot participant for a viewer that is host-admitted, admitted and connected, else null. */
  private eligibleParticipant(githubId: number): RoomParticipant | null {
    const participant = this.snapshot?.participants.find((p) => p.githubId === githubId);
    if (!participant || !this.hostAdmitted.has(githubId) || participant.state !== 'admitted' || !participant.connected) return null;
    return participant;
  }

  /** Answers a `command` or `controller-send`: `reason` null = accepted. */
  private sendCommandAck(entry: PeerEntry, clientId: string, reason: SharedCommandRefusal | null, position?: number): void {
    if (entry.closed) return;
    const ack: Extract<ControlPayload, { kind: 'command-ack' }> = reason === null
      ? position === undefined
        ? { kind: 'command-ack', clientId, status: 'accepted' }
        : { kind: 'command-ack', clientId, status: 'accepted', position }
      : { kind: 'command-ack', clientId, status: 'rejected', reason };
    this.sendEnvelope(entry, 'control', ack);
  }

  private onOutcome(item: QueuedPrompt, outcome: 'sent' | SharedSubmitReason): void {
    // Before the returns below: it is stored also when nobody is connected to hear it.
    if (outcome !== 'sent') item.onFailed?.(outcome);
    if (item.source !== 'contributor' || !item.author || item.clientId === null) return;
    const entry = this.peers.get(item.author.githubId);
    if (!entry) return;
    entry.pendingAcks.delete(item.clientId);
    this.sendAck(
      entry,
      outcome === 'sent'
        ? { kind: 'submit-ack', clientId: item.clientId, status: 'sent' }
        : { kind: 'submit-ack', clientId: item.clientId, status: 'rejected', reason: outcome },
    );
  }

  /** Drops the queued items of every author who is no longer an admitted contributor (FR-7). */
  private dropRevoked(previous: RoomSnapshot | null, snapshot: RoomSnapshot): void {
    const allowed = new Set(snapshot.participants.filter((p) => p.state === 'admitted' && p.contributor).map((p) => p.githubId));
    const ids = new Set([...(previous?.participants ?? []), ...snapshot.participants].map((p) => p.githubId));
    for (const githubId of ids) {
      if (allowed.has(githubId)) continue;
      for (const item of this.queue.dropAuthor(githubId)) this.onOutcome(item, 'grant_revoked');
    }
  }

  private sendAck(entry: PeerEntry, ack: Extract<ControlPayload, { kind: 'submit-ack' }>): void {
    if (!entry.closed) this.sendEnvelope(entry, 'control', ack);
  }

  private onDraftMessage(entry: PeerEntry, data: string | Buffer): void {
    if (this.readOnly || entry.closed || entry.helloState !== 'negotiated' || typeof data !== 'string') return;
    const result = entry.draftReader.read(data);
    if (result.kind !== 'envelope' || result.envelope.ch !== 'drafts') return;
    const payload = result.envelope.payload as { text?: unknown } | null;
    if (typeof payload !== 'object' || payload === null || typeof payload.text !== 'string') return;
    const participant = this.snapshot?.participants.find((p) => p.githubId === entry.githubId);
    if (!participant) return;
    this.drafts.update({ githubId: entry.githubId, login: participant.login, avatarUrl: participant.avatarUrl }, payload.text);
  }

  /** Sends the current drafts (minus the peer's own) once its `drafts` channel and hello are both ready. */
  private maybeSyncDrafts(entry: PeerEntry): void {
    if (this.readOnly || entry.closed || entry.draftsSynced || entry.helloState !== 'negotiated' || !entry.open.has('drafts')) return;
    entry.draftsSynced = true;
    for (const payload of this.drafts.payloads()) {
      if (payload.authorGithubId !== entry.githubId) this.sendEnvelope(entry, 'drafts', payload);
    }
  }

  private relayDraft(payload: DraftPayload): void {
    for (const entry of [...this.peers.values()]) {
      if (entry.draftsSynced && entry.githubId !== payload.authorGithubId) this.sendEnvelope(entry, 'drafts', payload);
    }
  }

  private maybeAttachConversation(entry: PeerEntry): void {
    if (this.readOnly || entry.closed || entry.helloState !== 'negotiated' || !entry.open.has('conversation') || entry.conversationAttached) {
      return;
    }
    entry.conversationAttached = true;
    void this.deps.bridge.attach({ send: (payload) => this.sendConversation(entry, payload) }).then((detach) => {
      if (entry.closed) detach();
      else entry.detachConversation = detach;
    });
  }

  private setTerminalWatch(entry: PeerEntry, watch: boolean): void {
    if (entry.terminalWatch === watch) return;
    entry.terminalWatch = watch;
    if (watch) {
      this.maybeAttachTerminal(entry);
      return;
    }
    entry.terminalGeneration++;
    const detach = entry.detachTerminal;
    entry.detachTerminal = null;
    detach?.();
  }

  /** A timelapse share's source attaches once the peer's hello negotiated and its `timelapse` channel is open (PAN-6708). */
  private maybeAttachTimelapse(entry: PeerEntry): void {
    const source = this.deps.timelapse;
    if (!this.readOnly || !source || entry.closed || entry.helloState !== 'negotiated') return;
    if (!entry.open.has('timelapse') || entry.timelapseAttached) return;
    entry.timelapseAttached = true;
    void source.attach({ send: (payload) => this.sendTimelapse(entry, payload) }).then((detach) => {
      if (entry.closed) detach();
      else entry.detachTimelapse = detach;
    });
  }

  /** D17: an envelope over the cap becomes `unavailable too_large`. */
  private sendTimelapse(entry: PeerEntry, payload: TimelapseSharePayload): void {
    try {
      this.sendEnvelope(entry, 'timelapse', payload);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      this.sendEnvelope(entry, 'timelapse', { kind: 'unavailable', reason: 'too_large' });
    }
  }

  private maybeAttachTerminal(entry: PeerEntry): void {
    if (this.readOnly || entry.closed || entry.helloState !== 'negotiated' || !entry.terminalWatch) return;
    if (!entry.open.has('terminal') || entry.detachTerminal !== null) return;
    const generation = ++entry.terminalGeneration;
    void this.deps.terminal.attach({ send: (payload) => this.sendTerminal(entry, generation, payload) }).then((detach) => {
      if (entry.closed || entry.terminalGeneration !== generation) detach();
      else entry.detachTerminal = detach;
    });
  }

  private sendTerminal(entry: PeerEntry, generation: number, payload: TerminalPayload): void {
    if (entry.terminalGeneration !== generation) return;
    try {
      this.sendEnvelope(entry, 'terminal', payload);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }

  private maybeSendPresence(entry: PeerEntry): void {
    if (entry.closed || entry.helloState !== 'negotiated' || !entry.open.has('presence')) return;
    if (this.snapshot === null || this.labelValue === null) return;
    const controllerGithubId = this.controller.current(this.snapshot) ?? this.snapshot.dataOwner.githubId;
    const presence = presenceOf(this.snapshot, this.ctx.scope, this.labelValue, this.queueStatus, controllerGithubId);
    const json = JSON.stringify(presence);
    if (json === entry.presenceSent) return;
    entry.presenceSent = json;
    this.sendEnvelope(entry, 'presence', presence);
  }

  private sendConversation(entry: PeerEntry, payload: ConversationPayload): void {
    try {
      this.sendEnvelope(entry, 'conversation', payload);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      this.sendEnvelope(entry, 'conversation', { kind: 'unavailable', reason: 'history_too_large' });
    }
  }

  private sendEnvelope(
    entry: PeerEntry,
    ch: SharedChannel,
    payload: ControlPayload | ConversationPayload | PresencePayload | DraftPayload | TerminalPayload | TimelapseSharePayload,
  ): void {
    if (entry.closed) return;
    const writer = entry.writers.get(ch);
    if (!writer) return;
    const seq = (entry.seq.get(ch) ?? 0) + 1;
    // A RangeError (envelope too large) sends nothing, so it must not consume the seq.
    writer.send({ v: SHARED_WIRE_VERSION, ch, streamId: shareScopeId(this.ctx.scope), seq, t: this.deps.now(), payload });
    entry.seq.set(ch, seq);
  }

  private closePeer(entry: PeerEntry): void {
    if (entry.closed) return;
    entry.closed = true;
    if (this.peers.get(entry.githubId) === entry) this.peers.delete(entry.githubId);
    if (![...this.peers.values()].some((peer) => peer.helloState === 'negotiated')) this.queue.setWatching(false);
    entry.detachConversation?.();
    entry.detachConversation = null;
    entry.terminalGeneration++;
    entry.detachTerminal?.();
    entry.detachTerminal = null;
    entry.detachTimelapse?.();
    entry.detachTimelapse = null;
    for (const writer of entry.writers.values()) writer.close();
    for (const channel of entry.channels.values()) {
      try {
        channel.close();
      } catch {
        // Already closing.
      }
    }
    try {
      void entry.pc?.close().catch(() => undefined);
    } catch {
      // Already closed.
    }
  }
}

/** Only the three fields that name a person, so nothing else of a participant or a draft is stored or sent on. */
function identityOf({ githubId, login, avatarUrl }: ShareIdentity): ShareIdentity {
  return { githubId, login, avatarUrl };
}

/** The gate comes from `ShareManager`, because its door needs the hub. */
export function productionPeerHubDeps(conversationName: string, gate: PeerHubDeps['gate']): PeerHubDeps {
  return {
    createPeerConnection: (config) => new RTCPeerConnection(config) as unknown as HubPeerConnection,
    bridge: new ConversationBridge(conversationName, productionBridgeDeps()),
    queue: productionSubmitQueueDeps(conversationName),
    gate,
    terminal: new TerminalBridge(conversationName, productionTerminalBridgeDeps()),
    streamLabel: () => conversationLabel(conversationName),
    now: () => Date.now(),
  };
}
