import type {
  ConversationPayload,
  HostFrame,
  RoomParticipant,
  RoomSnapshot,
  ShareScope,
  SharedEnvelope,
  SignalData,
  TerminalPayload,
} from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ConversationSink } from '../conversation-bridge.js';
import type { TerminalSink } from '../terminal-bridge.js';
import {
  ICE_SERVERS_CACHE_MS,
  ICE_SERVERS_TIMEOUT_MS,
  PeerHub,
  type HubDataChannel,
  type HubPeerConnection,
  type PeerHubDeps,
} from '../peer-hub.js';
import { QUEUE_TICK_MS, type SubmitQueueDeps } from '../submit-queue.js';

const scope: ShareScope = { kind: 'conversation', conversationId: 'conv-a' };

type Listener<T extends unknown[]> = (...args: T) => void;

class Emitter<T extends unknown[]> {
  private readonly listeners = new Set<Listener<T>>();
  subscriptions = 0;
  readonly subscribe = (listener: Listener<T>) => {
    this.subscriptions++;
    this.listeners.add(listener);
    return { unSubscribe: () => void this.listeners.delete(listener) };
  };
  emit(...args: T): void {
    for (const listener of [...this.listeners]) listener(...args);
  }
}

class FakeChannel implements HubDataChannel {
  readyState = 'connecting';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  readonly sent: string[] = [];
  closed = false;
  readonly bufferedAmountLow = new Emitter<[]>();
  readonly onMessage = new Emitter<[string | Buffer]>();
  readonly stateChanged = new Emitter<[string]>();

  constructor(
    readonly label: string,
    readonly ordered: boolean,
  ) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.readyState = 'open';
    this.stateChanged.emit('open');
  }
}

class FakePeer implements HubPeerConnection {
  readonly channels: FakeChannel[] = [];
  readonly remote: Array<{ type: string; sdp: string }> = [];
  readonly candidates: Array<{ candidate: string; sdpMid?: string; sdpMLineIndex?: number }> = [];
  localDescription: { sdp: string } | null = null;
  closed = false;
  candidateOnSetLocal: string | null = null;
  readonly onIceCandidate = new Emitter<
    [{ toJSON(): { candidate?: string; sdpMid?: string | null; sdpMLineIndex?: number | null } } | undefined]
  >();
  readonly connectionStateChange = new Emitter<[string]>();

  constructor(readonly config: { iceServers: Array<{ urls: string[]; username?: string; credential?: string }> }) {}

  createDataChannel(label: string, options: { ordered: boolean }): FakeChannel {
    const channel = new FakeChannel(label, options.ordered);
    this.channels.push(channel);
    return channel;
  }

  async createOffer() {
    return { type: 'offer', sdp: 'offer-sdp' };
  }

  async setLocalDescription(description: { type: string; sdp: string }) {
    this.localDescription = { sdp: description.sdp };
    if (this.candidateOnSetLocal) this.emitCandidate(this.candidateOnSetLocal);
  }

  async setRemoteDescription(description: { type: 'answer'; sdp: string }) {
    this.remote.push(description);
  }

  async addIceCandidate(candidate: { candidate: string; sdpMid?: string; sdpMLineIndex?: number }) {
    this.candidates.push(candidate);
  }

  async close() {
    this.closed = true;
  }

  emitCandidate(candidate: string): void {
    this.onIceCandidate.emit({ toJSON: () => ({ candidate, sdpMid: '0', sdpMLineIndex: 0 }) });
  }

  channel(label: string): FakeChannel {
    const channel = this.channels.find((c) => c.label === label);
    if (!channel) throw new Error(`no channel ${label}`);
    return channel;
  }
}

function participant(githubId: number, state: 'lobby' | 'admitted', connected = true): RoomParticipant {
  return { githubId, login: `user${githubId}`, avatarUrl: `https://a/${githubId}`, state, contributor: false, connected };
}

function snapshot(...participants: RoomParticipant[]): RoomSnapshot {
  return {
    shortCode: 'ABC123',
    scope,
    dataOwner: { githubId: 1, login: 'owner', avatarUrl: 'https://a/1' },
    controllerGithubId: 1,
    hostConnected: true,
    participants,
    blocked: [],
  };
}

/** Every hub a test built; closed after each test so no queue ticker outlives it. */
const hubs: PeerHub[] = [];

afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
});

/** Lets the hub's promise chains (ICE wait, label, offer) run; setImmediate stays real. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function setup(
  options: {
    sendFrame?: (frame: HostFrame) => boolean;
    streamLabel?: () => Promise<string>;
    onPeer?: (peer: FakePeer) => void;
    attach?: PeerHubDeps['bridge']['attach'];
    queue?: Partial<SubmitQueueDeps>;
    admit?: PeerHubDeps['gate']['admit'];
    statuses?: PeerHubDeps['gate']['statuses'];
    terminalAttach?: PeerHubDeps['terminal']['attach'];
  } = {},
) {
  const frames: HostFrame[] = [];
  const peers: FakePeer[] = [];
  const bridge = {
    attach: vi.fn(options.attach ?? (async () => () => undefined)),
    expectAuthor: vi.fn((_text: string, _author: { login: string; avatarUrl: string }) => () => undefined),
    close: vi.fn(),
  };
  const queue = {
    deliver: vi.fn(options.queue?.deliver ?? (async () => ({ status: 200, body: {} }))),
    activity: vi.fn(options.queue?.activity ?? (async () => ({ working: false, lastMessageId: null }))),
    now: options.queue?.now ?? (() => Date.now()),
  };
  // The data owner's answer, so a test about something else never waits.
  const gate = { admit: vi.fn(options.admit ?? (async () => 'passed' as const)), statuses: options.statuses ?? (() => []) };
  const terminal = { attach: vi.fn(options.terminalAttach ?? (async () => () => undefined)), close: vi.fn() };
  const deps: PeerHubDeps = {
    createPeerConnection: (config) => {
      const peer = new FakePeer(config);
      options.onPeer?.(peer);
      peers.push(peer);
      return peer;
    },
    bridge,
    gate,
    queue,
    terminal,
    streamLabel: options.streamLabel ?? (async () => 'Fixture conversation'),
    now: () => Date.now(),
  };
  const hub = new PeerHub(
    {
      shortCode: 'ABC123',
      scope,
      sendFrame: (frame) => {
        frames.push(frame);
        return options.sendFrame?.(frame) ?? true;
      },
    },
    deps,
  );
  hubs.push(hub);
  const ofType = <T extends HostFrame['type']>(type: T) =>
    frames.filter((frame): frame is Extract<HostFrame, { type: T }> => frame.type === type);
  return { hub, frames, peers, bridge, gate, queue, terminal, ofType };
}

/** Admits a viewer and brings its peer connection up to a sent offer. */
async function connected(s: ReturnType<typeof setup>, githubId = 7): Promise<FakePeer> {
  s.hub.admit(githubId);
  s.hub.onSnapshot(snapshot(participant(githubId, 'admitted')));
  await settle();
  if (s.ofType('ice-servers').length > 0 && s.peers.length === 0) s.hub.onIceServers([]);
  await settle();
  const peer = s.peers.at(-1);
  if (!peer) throw new Error('no peer');
  return peer;
}

describe('PeerHub admission gate, signaling and ICE', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('never connects a viewer the host did not admit, whatever the snapshot says (NFR-4)', async () => {
    const s = setup();
    s.hub.onSnapshot(snapshot(participant(7, 'admitted')));
    await settle();
    s.hub.onSignal(7, { sdp: { type: 'answer', sdp: 'answer-sdp' } });
    await settle();
    expect(s.peers).toEqual([]);
    expect(s.frames).toEqual([]);
    expect(s.hub.peerCount()).toBe(0);
  });

  it('offers an admitted, connected viewer one connection with five ordered channels', async () => {
    const s = setup();
    s.hub.admit(7);
    s.hub.onSnapshot(snapshot(participant(7, 'lobby')));
    await settle();
    expect(s.frames).toEqual([]);

    s.hub.onSnapshot(snapshot(participant(7, 'admitted')));
    await settle();
    expect(s.frames).toEqual([{ type: 'ice-servers' }]);
    expect(s.peers).toEqual([]);

    s.hub.onIceServers([{ urls: ['stun:x'] }]);
    await settle();
    expect(s.peers).toHaveLength(1);
    const peer = s.peers[0] as FakePeer;
    expect(peer.config).toEqual({ iceServers: [{ urls: ['stun:x'] }] });
    expect(peer.channels.map((c) => c.label)).toEqual(['control', 'conversation', 'drafts', 'terminal', 'presence', 'timelapse']);
    expect(peer.channels.every((c) => c.ordered)).toBe(true);
    expect(s.ofType('signal')).toEqual([{ type: 'signal', githubId: 7, data: { sdp: { type: 'offer', sdp: 'offer-sdp' } } }]);

    s.hub.onSnapshot(snapshot(participant(7, 'admitted')));
    await settle();
    expect(s.peers).toHaveLength(1);
    expect(s.hub.peerCount()).toBe(1);
  });

  it('passes TURN credentials through to the peer connection', async () => {
    const s = setup();
    s.hub.admit(7);
    s.hub.onSnapshot(snapshot(participant(7, 'admitted')));
    await settle();
    s.hub.onIceServers([{ urls: ['turn:t?transport=udp', 'turns:t:443'], username: 'u', credential: 'c' }]);
    await settle();
    expect(s.peers[0]?.config).toEqual({
      iceServers: [{ urls: ['turn:t?transport=udp', 'turns:t:443'], username: 'u', credential: 'c' }],
    });
  });

  it('sends a candidate gathered before the offer after the offer', async () => {
    const s = setup({ onPeer: (peer) => (peer.candidateOnSetLocal = 'candidate:1') });
    await connected(s);
    expect(s.ofType('signal').map((frame) => frame.data)).toEqual([
      { sdp: { type: 'offer', sdp: 'offer-sdp' } },
      { candidate: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 } },
    ]);
  });

  it('sends a candidate gathered after the offer at once and skips an empty one', async () => {
    const s = setup();
    const peer = await connected(s);
    peer.emitCandidate('');
    peer.onIceCandidate.emit(undefined);
    peer.emitCandidate('candidate:2');
    expect(s.ofType('signal').slice(1).map((frame) => frame.data)).toEqual([
      { candidate: { candidate: 'candidate:2', sdpMid: '0', sdpMLineIndex: 0 } },
    ]);
  });

  it('applies remote candidates only after the answer and ignores an inbound offer', async () => {
    const s = setup();
    const peer = await connected(s);
    const candidate: SignalData = { candidate: { candidate: 'candidate:r', sdpMid: '0', sdpMLineIndex: null } };
    s.hub.onSignal(7, candidate);
    await settle();
    expect(peer.candidates).toEqual([]);

    s.hub.onSignal(7, { sdp: { type: 'offer', sdp: 'viewer-offer' } });
    await settle();
    expect(peer.remote).toEqual([]);

    s.hub.onSignal(7, { sdp: { type: 'answer', sdp: 'answer-sdp' } });
    await settle();
    expect(peer.remote).toEqual([{ type: 'answer', sdp: 'answer-sdp' }]);
    expect(peer.candidates).toEqual([{ candidate: 'candidate:r', sdpMid: '0', sdpMLineIndex: undefined }]);

    s.hub.onSignal(7, { candidate: { candidate: 'candidate:s', sdpMid: null, sdpMLineIndex: 0 } });
    await settle();
    expect(peer.candidates.at(-1)).toEqual({ candidate: 'candidate:s', sdpMid: undefined, sdpMLineIndex: 0 });
  });

  it('closes the peer of a viewer who disconnects and offers again when it returns', async () => {
    const s = setup();
    const first = await connected(s);
    s.hub.onSnapshot(snapshot(participant(7, 'admitted', false)));
    expect(first.closed).toBe(true);
    expect(first.channels.every((c) => c.closed)).toBe(true);
    expect(s.hub.peerCount()).toBe(0);

    s.hub.onSnapshot(snapshot(participant(7, 'admitted', true)));
    await settle();
    expect(s.peers).toHaveLength(2);
    expect(s.hub.peerCount()).toBe(1);
  });

  it('closes a removed viewer at once and never offers it again', async () => {
    const s = setup();
    const peer = await connected(s);
    s.hub.remove(7);
    expect(peer.closed).toBe(true);
    s.hub.onSnapshot(snapshot(participant(7, 'admitted')));
    await settle();
    expect(s.peers).toHaveLength(1);
    expect(s.hub.peerCount()).toBe(0);
  });

  it('drops a viewer the snapshot no longer lists from the host-admitted set', async () => {
    const s = setup();
    const peer = await connected(s);
    s.hub.onSnapshot(snapshot());
    expect(peer.closed).toBe(true);
    s.hub.onSnapshot(snapshot(participant(7, 'admitted')));
    await settle();
    expect(s.peers).toHaveLength(1);
  });

  it('shares one ice-servers request between viewers starting together', async () => {
    const s = setup();
    s.hub.admit(7);
    s.hub.admit(8);
    s.hub.onSnapshot(snapshot(participant(7, 'admitted'), participant(8, 'admitted')));
    await settle();
    expect(s.ofType('ice-servers')).toHaveLength(1);
    s.hub.onIceServersUnavailable();
    await settle();
    expect(s.peers.map((peer) => peer.config)).toEqual([{ iceServers: [] }, { iceServers: [] }]);
  });

  it('does not cache an unavailable answer', async () => {
    const s = setup();
    s.hub.admit(7);
    s.hub.onSnapshot(snapshot(participant(7, 'admitted')));
    await settle();
    s.hub.onIceServersUnavailable();
    await settle();
    s.hub.admit(8);
    s.hub.onSnapshot(snapshot(participant(7, 'admitted'), participant(8, 'admitted')));
    await settle();
    expect(s.ofType('ice-servers')).toHaveLength(2);
  });

  it('falls back to host candidates when the service does not answer within 5 s', async () => {
    const s = setup();
    s.hub.admit(7);
    s.hub.onSnapshot(snapshot(participant(7, 'admitted')));
    await settle();
    await vi.advanceTimersByTimeAsync(ICE_SERVERS_TIMEOUT_MS - 1);
    expect(s.peers).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(s.peers.map((peer) => peer.config)).toEqual([{ iceServers: [] }]);
  });

  it('reuses a cached ICE list for 50 minutes', async () => {
    const s = setup();
    s.hub.admit(7);
    s.hub.onSnapshot(snapshot(participant(7, 'admitted')));
    await settle();
    s.hub.onIceServers([{ urls: ['stun:x'] }]);
    await settle();

    await vi.advanceTimersByTimeAsync(ICE_SERVERS_CACHE_MS - 1);
    s.hub.admit(8);
    s.hub.onSnapshot(snapshot(participant(7, 'admitted'), participant(8, 'admitted')));
    await settle();
    expect(s.ofType('ice-servers')).toHaveLength(1);
    expect(s.peers[1]?.config).toEqual({ iceServers: [{ urls: ['stun:x'] }] });

    await vi.advanceTimersByTimeAsync(1);
    s.hub.admit(9);
    s.hub.onSnapshot(snapshot(participant(7, 'admitted'), participant(8, 'admitted'), participant(9, 'admitted')));
    await settle();
    expect(s.ofType('ice-servers')).toHaveLength(2);
  });

  it('removes a failed peer and offers a new one on the next eligible snapshot', async () => {
    const s = setup();
    const peer = await connected(s);
    peer.connectionStateChange.emit('failed');
    expect(peer.closed).toBe(true);
    expect(s.hub.peerCount()).toBe(0);
    s.hub.onSnapshot(snapshot(participant(7, 'admitted')));
    await settle();
    expect(s.peers).toHaveLength(2);
  });

  it('closes the peer when the host socket cannot send its signal', async () => {
    const s = setup({ sendFrame: (frame) => frame.type !== 'signal' });
    const peer = await connected(s);
    expect(peer.closed).toBe(true);
    expect(s.hub.peerCount()).toBe(0);
  });

  it('closes every peer and the bridge on close, then ignores everything', async () => {
    const s = setup();
    const peer = await connected(s);
    s.hub.close();
    expect(peer.closed).toBe(true);
    expect(s.bridge.close).toHaveBeenCalledTimes(1);
    s.hub.admit(8);
    s.hub.onSnapshot(snapshot(participant(7, 'admitted'), participant(8, 'admitted')));
    await settle();
    expect(s.peers).toHaveLength(1);
    expect(s.hub.peerCount()).toBe(0);
  });
});

function viewerHello(hello: Record<string, unknown> = {}, seq = 1): string {
  return JSON.stringify({
    v: 1,
    ch: 'control',
    streamId: 'conv-a',
    seq,
    t: 1,
    payload: { kind: 'hello', hello: { v: 1, scopeKinds: ['conversation'], scope, ...hello } },
  });
}

const envelopes = (channel: FakeChannel) => channel.sent.map((part) => JSON.parse(part) as SharedEnvelope);

describe('PeerHub hello and conversation content', () => {
  it('sends the host hello as the first control envelope', async () => {
    const s = setup();
    const peer = await connected(s);
    peer.channel('control').open();
    expect(envelopes(peer.channel('control'))).toEqual([
      {
        v: 1,
        ch: 'control',
        streamId: 'conv-a',
        seq: 1,
        t: expect.any(Number),
        payload: { kind: 'hello', hello: { v: 1, scopeKinds: ['conversation', 'timelapse'], scope } },
      },
    ]);
  });

  it('sends no conversation content before the viewer hello, then the history as seq 1', async () => {
    const history: ConversationPayload = {
      kind: 'history',
      messages: [{ id: 'm1', role: 'user', text: 'hi', createdAt: '2026-11-03T00:00:00Z' }],
    };
    const s = setup({
      attach: async (sink: ConversationSink) => {
        sink.send(history);
        return () => undefined;
      },
    });
    const peer = await connected(s);
    peer.channel('control').open();
    peer.channel('conversation').open();
    await settle();
    expect(s.bridge.attach).not.toHaveBeenCalled();
    expect(peer.channel('conversation').sent).toEqual([]);

    peer.channel('control').onMessage.emit(viewerHello());
    await settle();
    expect(s.bridge.attach).toHaveBeenCalledTimes(1);
    expect(envelopes(peer.channel('conversation'))).toEqual([
      { v: 1, ch: 'conversation', streamId: 'conv-a', seq: 1, t: expect.any(Number), payload: history },
    ]);

    peer.channel('control').onMessage.emit(viewerHello({}, 2));
    await settle();
    expect(s.bridge.attach).toHaveBeenCalledTimes(1);
    // The host hello and the identity (PAN-4478); a repeated hello sends nothing.
    expect(peer.channel('control').sent).toHaveLength(2);
  });

  it('attaches when the conversation channel opens after the hello negotiated', async () => {
    const s = setup();
    const peer = await connected(s);
    peer.channel('control').open();
    peer.channel('control').onMessage.emit(viewerHello());
    expect(s.bridge.attach).not.toHaveBeenCalled();
    peer.channel('conversation').open();
    expect(s.bridge.attach).toHaveBeenCalledTimes(1);
  });

  it('answers a failed negotiation with a control error and never attaches', async () => {
    const s = setup();
    const peer = await connected(s);
    peer.channel('control').open();
    peer.channel('conversation').open();
    peer.channel('control').onMessage.emit(viewerHello({ scopeKinds: [] }));
    peer.channel('control').onMessage.emit(viewerHello({}, 2));
    await settle();
    expect(envelopes(peer.channel('control')).map((e) => e.payload)).toEqual([
      { kind: 'hello', hello: { v: 1, scopeKinds: ['conversation', 'timelapse'], scope } },
      { kind: 'error', code: 'scope_kind_unsupported' },
    ]);
    expect(s.bridge.attach).not.toHaveBeenCalled();
  });

  it('ignores a binary control message and a control message that is not a hello', async () => {
    const s = setup();
    const peer = await connected(s);
    peer.channel('control').open();
    peer.channel('conversation').open();
    peer.channel('control').onMessage.emit(Buffer.from(viewerHello()));
    peer.channel('control').onMessage.emit('not json');
    await settle();
    expect(s.bridge.attach).not.toHaveBeenCalled();
    expect(peer.channel('control').sent).toHaveLength(1);
  });

  it('sends unavailable history_too_large when the history is over the envelope limit', async () => {
    const s = setup({
      attach: async (sink: ConversationSink) => {
        sink.send({
          kind: 'history',
          messages: [{ id: 'm1', role: 'user', text: 'a'.repeat(33 * 1024 * 1024), createdAt: '2026-11-03T00:00:00Z' }],
        });
        return () => undefined;
      },
    });
    const peer = await connected(s);
    peer.channel('control').open();
    peer.channel('conversation').open();
    peer.channel('control').onMessage.emit(viewerHello());
    await settle();
    expect(envelopes(peer.channel('conversation'))).toEqual([
      {
        v: 1,
        ch: 'conversation',
        streamId: 'conv-a',
        seq: 1,
        t: expect.any(Number),
        payload: { kind: 'unavailable', reason: 'history_too_large' },
      },
    ]);
  });

  it('detaches the conversation when the peer closes', async () => {
    const detach = vi.fn();
    const s = setup({ attach: async () => detach });
    const peer = await connected(s);
    peer.channel('control').open();
    peer.channel('conversation').open();
    peer.channel('control').onMessage.emit(viewerHello());
    await settle();
    s.hub.remove(7);
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it('never reads from terminal and sends on it only after a watch', async () => {
    const s = setup({
      terminalAttach: async (sink: TerminalSink) => {
        sink.send({ kind: 'output', data: 'x' });
        return () => undefined;
      },
    });
    const peer = await connected(s);
    for (const channel of peer.channels) channel.open();
    peer.channel('control').onMessage.emit(viewerHello());
    await settle();
    expect(peer.channel('drafts').sent).toEqual([]);
    expect(peer.channel('terminal').sent).toEqual([]);
    expect(s.terminal.attach).not.toHaveBeenCalled();
    expect(peer.channels.map((c) => [c.label, c.onMessage.subscriptions])).toEqual([
      ['control', 1],
      ['conversation', 0],
      ['drafts', 1],
      ['terminal', 0],
      ['presence', 0],
      ['timelapse', 0],
    ]);
  });

  it('ignores a control message over the 64 Ki inbound cap (NFR-3)', async () => {
    const s = setup();
    const peer = await connected(s);
    peer.channel('control').open();
    peer.channel('conversation').open();
    const big = viewerHello({ padding: 'x'.repeat(70_000) });
    expect(big.length).toBeGreaterThan(70_000);
    peer.channel('control').onMessage.emit(big);
    await settle();
    expect(s.bridge.attach).not.toHaveBeenCalled();
    expect(peer.channel('control').sent).toHaveLength(1);
  });
});

describe('PeerHub presence', () => {
  async function negotiatedWithPresence(s: ReturnType<typeof setup>): Promise<FakePeer> {
    const peer = await connected(s);
    peer.channel('control').open();
    peer.channel('control').onMessage.emit(viewerHello());
    peer.channel('presence').open();
    return peer;
  }

  it('sends the roster with the data owner first and no connected or blocked fields', async () => {
    const s = setup();
    const peer = await negotiatedWithPresence(s);
    const sent = envelopes(peer.channel('presence'));
    expect(sent).toEqual([
      {
        v: 1,
        ch: 'presence',
        streamId: 'conv-a',
        seq: 1,
        t: expect.any(Number),
        payload: {
          controllerGithubId: 1,
          participants: [
            { githubId: 1, login: 'owner', avatarUrl: 'https://a/1', state: 'admitted', contributor: false, isHost: true },
            { githubId: 7, login: 'user7', avatarUrl: 'https://a/7', state: 'admitted', contributor: false, isHost: false },
          ],
          streams: [{ streamId: 'conv-a', label: 'Fixture conversation', kind: 'conversation', agentWorking: false, queued: 0 }],
        },
      },
    ]);
    expect(peer.channel('presence').sent[0]).not.toMatch(/"connected"|"blocked"/);
  });

  it('sends nothing for an unchanged roster and a new envelope when someone joins the lobby', async () => {
    const s = setup();
    const peer = await negotiatedWithPresence(s);
    s.hub.onSnapshot(snapshot(participant(7, 'admitted')));
    s.hub.onSnapshot(snapshot(participant(7, 'admitted'), participant(8, 'lobby', false)));
    s.hub.onSnapshot(snapshot(participant(7, 'admitted'), participant(8, 'lobby', true)));
    const sent = envelopes(peer.channel('presence'));
    expect(sent.map((e) => e.seq)).toEqual([1, 2]);
    const roster = (sent[1]?.payload as { participants: Array<{ githubId: number; state: string }> }).participants;
    expect(roster.map((p) => [p.githubId, p.state])).toEqual([
      [1, 'admitted'],
      [7, 'admitted'],
      [8, 'lobby'],
    ]);
  });

  it('sends no presence to a peer whose hello has not negotiated', async () => {
    const s = setup();
    const peer = await connected(s);
    peer.channel('control').open();
    peer.channel('presence').open();
    s.hub.onSnapshot(snapshot(participant(7, 'admitted'), participant(8, 'lobby')));
    expect(peer.channel('presence').sent).toEqual([]);
  });

  it('labels the stream with the conversation name when the label lookup fails', async () => {
    const s = setup({ streamLabel: async () => Promise.reject(new Error('db down')) });
    const peer = await negotiatedWithPresence(s);
    const payload = envelopes(peer.channel('presence'))[0]?.payload as { streams: unknown };
    expect(payload.streams).toEqual([{ streamId: 'conv-a', label: 'conv-a', kind: 'conversation', agentWorking: false, queued: 0 }]);
  });
});

function viewerDraft(payload: Record<string, unknown>, seq = 1): string {
  return JSON.stringify({ v: 1, ch: 'drafts', streamId: 'conv-a', seq, t: 1, payload });
}

const draftsSent = (peer: FakePeer) => envelopes(peer.channel('drafts')).map((e) => e.payload as Record<string, unknown>);

describe('PeerHub drafts', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Admits viewers 7 and 8 and brings both peers to a sent offer. */
  async function twoViewers(s: ReturnType<typeof setup>): Promise<[FakePeer, FakePeer]> {
    s.hub.admit(7);
    s.hub.admit(8);
    s.hub.onSnapshot(snapshot(participant(7, 'admitted'), participant(8, 'admitted')));
    await settle();
    s.hub.onIceServers([]);
    await settle();
    const [seven, eight] = s.peers;
    if (!seven || !eight) throw new Error('no peers');
    return [seven, eight];
  }

  function negotiate(peer: FakePeer): void {
    peer.channel('control').open();
    peer.channel('control').onMessage.emit(viewerHello());
  }

  function ready(peer: FakePeer): void {
    negotiate(peer);
    peer.channel('drafts').open();
  }

  it('relays a draft to the other viewers with the sender\'s identity, never to the sender (FR-1)', async () => {
    const s = setup();
    const [seven, eight] = await twoViewers(s);
    ready(seven);
    ready(eight);
    seven.channel('drafts').onMessage.emit(viewerDraft({ text: 'hi', authorGithubId: 999, authorLogin: 'mallory' }));
    expect(draftsSent(eight)).toEqual([{ authorGithubId: 7, authorLogin: 'user7', text: 'hi', updatedAt: expect.any(Number) }]);
    expect(envelopes(eight.channel('drafts'))[0]?.seq).toBe(1);
    expect(seven.channel('drafts').sent).toEqual([]);
    expect(s.hub.draftsView()).toEqual([
      expect.objectContaining({ githubId: 7, login: 'user7', avatarUrl: 'https://a/7', text: 'hi' }),
    ]);
  });

  it('reads no draft before the hello negotiates', async () => {
    const s = setup();
    const [seven, eight] = await twoViewers(s);
    seven.channel('drafts').open();
    ready(eight);
    seven.channel('drafts').onMessage.emit(viewerDraft({ text: 'early' }));
    expect(s.hub.draftsView()).toEqual([]);
    expect(eight.channel('drafts').sent).toEqual([]);
  });

  it('sends a later viewer the existing drafts, minus its own, once', async () => {
    const s = setup();
    const [seven, eight] = await twoViewers(s);
    ready(seven);
    seven.channel('drafts').onMessage.emit(viewerDraft({ text: 'from seven' }));
    negotiate(eight);
    eight.channel('drafts').onMessage.emit(viewerDraft({ text: 'mine' }));
    expect(draftsSent(seven).map((p) => p.text)).toEqual(['mine']);
    eight.channel('drafts').open();
    s.hub.onSnapshot(snapshot(participant(7, 'admitted'), participant(8, 'admitted')));
    expect(draftsSent(eight).map((p) => [p.authorGithubId, p.text])).toEqual([[7, 'from seven']]);
  });

  it('relays the deletion of a draft whose author left the admitted set', async () => {
    const s = setup();
    const [seven, eight] = await twoViewers(s);
    ready(seven);
    ready(eight);
    seven.channel('drafts').onMessage.emit(viewerDraft({ text: 'hi' }));
    await vi.advanceTimersByTimeAsync(500);
    s.hub.onSnapshot(snapshot(participant(8, 'admitted')));
    expect(draftsSent(eight).map((p) => [p.authorGithubId, p.text])).toEqual([[7, 'hi'], [7, '']]);
    expect(s.hub.draftsView()).toEqual([]);
  });

  it('ignores a draft payload without a string text', async () => {
    const s = setup();
    const [seven] = await twoViewers(s);
    ready(seven);
    seven.channel('drafts').onMessage.emit(viewerDraft({ text: 5 }));
    seven.channel('drafts').onMessage.emit(Buffer.from(viewerDraft({ text: 'binary' })));
    expect(s.hub.draftsView()).toEqual([]);
  });
});

function viewerSubmit(clientId: string, text: string, seq = 2): string {
  return JSON.stringify({ v: 1, ch: 'control', streamId: 'conv-a', seq, t: 1, payload: { kind: 'submit', clientId, text } });
}

/** The control payloads after the host hello, without the identity (PAN-4478). */
const controlPayloads = (peer: FakePeer) =>
  envelopes(peer.channel('control'))
    .map((e) => e.payload as Record<string, unknown>)
    .slice(1)
    .filter((payload) => payload['kind'] !== 'identity');

describe('PeerHub prompts', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const contributor = (githubId: number): RoomParticipant => ({ ...participant(githubId, 'admitted'), contributor: true });
  const owner = { githubId: 1, login: 'owner', avatarUrl: 'https://a/1' };

  /** Admits the participants and brings each peer to a sent offer, in order. */
  async function viewers(s: ReturnType<typeof setup>, ...participants: RoomParticipant[]): Promise<FakePeer[]> {
    for (const p of participants) s.hub.admit(p.githubId);
    s.hub.onSnapshot(snapshot(...participants));
    await settle();
    s.hub.onIceServers([]);
    await settle();
    return s.peers.slice();
  }

  function negotiate(peer: FakePeer): void {
    peer.channel('control').open();
    peer.channel('control').onMessage.emit(viewerHello());
  }

  it('acknowledges a contributor submit queued, then sent, and credits the author before delivery', async () => {
    const s = setup();
    const [seven] = await viewers(s, contributor(7));
    if (!seven) throw new Error('no peer');
    negotiate(seven);
    seven.channel('control').onMessage.emit(viewerSubmit('c1', 'Do it'));
    await settle();
    expect(controlPayloads(seven)).toEqual([{ kind: 'submit-ack', clientId: 'c1', status: 'queued', position: 1 }]);
    await vi.advanceTimersByTimeAsync(QUEUE_TICK_MS);
    expect(s.queue.deliver).toHaveBeenCalledWith('Do it');
    expect(s.bridge.expectAuthor).toHaveBeenCalledWith('Do it', { login: 'user7', avatarUrl: 'https://a/7' });
    expect(s.bridge.expectAuthor.mock.invocationCallOrder[0]).toBeLessThan(s.queue.deliver.mock.invocationCallOrder[0] ?? 0);
    expect(controlPayloads(seven).at(-1)).toEqual({ kind: 'submit-ack', clientId: 'c1', status: 'sent' });
    expect(envelopes(seven.channel('control')).map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  });

  it('rejects a non-contributor submit and never delivers it', async () => {
    const s = setup();
    const [seven] = await viewers(s, participant(7, 'admitted'));
    if (!seven) throw new Error('no peer');
    negotiate(seven);
    seven.channel('control').onMessage.emit(viewerSubmit('c1', 'Do it'));
    expect(controlPayloads(seven)).toEqual([{ kind: 'submit-ack', clientId: 'c1', status: 'rejected', reason: 'not_contributor' }]);
    await vi.advanceTimersByTimeAsync(QUEUE_TICK_MS * 3);
    expect(s.queue.deliver).not.toHaveBeenCalled();
  });

  it('ignores a submit before the hello and a submit with a bad client id', async () => {
    const s = setup();
    const [seven] = await viewers(s, contributor(7));
    if (!seven) throw new Error('no peer');
    seven.channel('control').open();
    seven.channel('control').onMessage.emit(viewerSubmit('c1', 'Too early', 1));
    seven.channel('control').onMessage.emit(viewerHello());
    seven.channel('control').onMessage.emit(viewerSubmit('a b', 'Bad id'));
    seven.channel('control').onMessage.emit(viewerSubmit('x'.repeat(65), 'Long id'));
    expect(controlPayloads(seven)).toEqual([]);
    expect(s.hub.queueView().items).toEqual([]);
  });

  it('ignores a repeated client id while its item is still queued', async () => {
    const s = setup({ queue: { activity: async () => ({ working: true, lastMessageId: null }) } });
    const [seven] = await viewers(s, contributor(7));
    if (!seven) throw new Error('no peer');
    negotiate(seven);
    seven.channel('control').onMessage.emit(viewerSubmit('c1', 'Do it'));
    seven.channel('control').onMessage.emit(viewerSubmit('c1', 'Do it', 3));
    await settle();
    seven.channel('control').onMessage.emit(viewerSubmit('c1', 'Do it', 4));
    await settle();
    expect(s.gate.admit).toHaveBeenCalledTimes(1);
    expect(controlPayloads(seven)).toHaveLength(1);
    expect(s.hub.queueView().items).toHaveLength(1);
  });

  it('rejects queued items as grant_revoked when a snapshot removes the contributor grant (FR-7)', async () => {
    const s = setup({ queue: { activity: async () => ({ working: true, lastMessageId: null }) } });
    const [seven] = await viewers(s, contributor(7));
    if (!seven) throw new Error('no peer');
    negotiate(seven);
    seven.channel('control').onMessage.emit(viewerSubmit('c1', 'Do it'));
    await settle();
    s.hub.onSnapshot(snapshot(participant(7, 'admitted')));
    expect(controlPayloads(seven).at(-1)).toEqual({ kind: 'submit-ack', clientId: 'c1', status: 'rejected', reason: 'grant_revoked' });
    expect(s.hub.queueView().items).toEqual([]);
  });

  it('carries agentWorking and queued in presence after the status changes (FR-10)', async () => {
    const s = setup({ queue: { activity: async () => ({ working: true, lastMessageId: null }) } });
    const [seven] = await viewers(s, contributor(7));
    if (!seven) throw new Error('no peer');
    negotiate(seven);
    seven.channel('presence').open();
    seven.channel('control').onMessage.emit(viewerSubmit('c1', 'One'));
    seven.channel('control').onMessage.emit(viewerSubmit('c2', 'Two', 3));
    await settle();
    await vi.advanceTimersByTimeAsync(QUEUE_TICK_MS);
    const last = envelopes(seven.channel('presence')).at(-1)?.payload as { streams: Array<Record<string, unknown>> };
    expect(last.streams[0]).toMatchObject({ agentWorking: true, queued: 2 });
  });

  it('sends a picked draft for its author: draft-sent to the author, deletion to the others', async () => {
    const s = setup();
    const [seven, eight] = await viewers(s, participant(7, 'admitted'), participant(8, 'admitted'));
    if (!seven || !eight) throw new Error('no peers');
    for (const peer of [seven, eight]) {
      negotiate(peer);
      peer.channel('drafts').open();
    }
    seven.channel('drafts').onMessage.emit(viewerDraft({ text: 'from seven' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(s.hub.sendFromController({ text: 'edited', draftGithubId: 7 }, owner)).toEqual({ ok: true, position: 1 });
    expect(controlPayloads(seven)).toEqual([{ kind: 'draft-sent' }]);
    expect(draftsSent(eight).map((p) => p.text)).toEqual(['from seven', '']);
    expect(s.hub.queueView().items).toEqual([expect.objectContaining({ login: 'user7', source: 'controller', text: 'edited' })]);
    await vi.advanceTimersByTimeAsync(QUEUE_TICK_MS);
    expect(s.bridge.expectAuthor).toHaveBeenCalledWith('edited', { login: 'user7', avatarUrl: 'https://a/7' });
    expect(s.queue.deliver).toHaveBeenCalledWith('edited');
  });

  it('refuses a controller command prefix and keeps the picked draft', async () => {
    const s = setup();
    const [seven] = await viewers(s, participant(7, 'admitted'));
    if (!seven) throw new Error('no peer');
    negotiate(seven);
    seven.channel('drafts').onMessage.emit(viewerDraft({ text: 'keep me' }));
    expect(s.hub.sendFromController({ text: '!rm' }, owner)).toEqual({ ok: false, reason: 'invalid_prompt' });
    expect(s.hub.sendFromController({ text: '/clear', draftGithubId: 7 }, owner)).toEqual({ ok: false, reason: 'invalid_prompt' });
    expect(s.hub.draftsView().map((d) => d.text)).toEqual(['keep me']);
    expect(controlPayloads(seven)).toEqual([]);
  });

  it('credits a controller send without a draft to the data owner', async () => {
    const s = setup();
    expect(s.hub.sendFromController({ text: 'From the host' }, owner)).toEqual({ ok: true, position: 1 });
    expect(s.hub.queueView().items).toEqual([expect.objectContaining({ login: 'owner', source: 'controller' })]);
  });
});

function viewerWatch(watch: unknown, seq = 2): string {
  return JSON.stringify({ v: 1, ch: 'control', streamId: 'conv-a', seq, t: 1, payload: { kind: 'terminal-watch', watch } });
}

describe('PeerHub terminal watch', () => {
  /** A terminal dep that records each attach's sink and detach. */
  function recordingTerminal() {
    const sinks: TerminalSink[] = [];
    const detaches: Array<ReturnType<typeof vi.fn>> = [];
    const attach = async (sink: TerminalSink) => {
      sinks.push(sink);
      const detach = vi.fn();
      detaches.push(detach);
      return detach;
    };
    return { sinks, detaches, attach };
  }

  async function negotiated(s: ReturnType<typeof setup>): Promise<FakePeer> {
    const peer = await connected(s);
    for (const channel of peer.channels) channel.open();
    peer.channel('control').onMessage.emit(viewerHello());
    await settle();
    return peer;
  }

  const snapshotPayload: TerminalPayload = { kind: 'snapshot', cols: 100, rows: 30, data: 'SCREEN' };

  it('ignores a watch that arrives before the viewer hello', async () => {
    const s = setup();
    const peer = await connected(s);
    for (const channel of peer.channels) channel.open();
    peer.channel('control').onMessage.emit(viewerWatch(true, 1));
    await settle();
    expect(s.terminal.attach).not.toHaveBeenCalled();
  });

  it('attaches once after negotiation and sends the snapshot as terminal seq 1', async () => {
    const rec = recordingTerminal();
    const s = setup({ terminalAttach: rec.attach });
    const peer = await negotiated(s);

    peer.channel('control').onMessage.emit(viewerWatch(true));
    await settle();
    rec.sinks[0]!.send(snapshotPayload);
    peer.channel('control').onMessage.emit(viewerWatch(true, 3));
    await settle();

    expect(s.terminal.attach).toHaveBeenCalledTimes(1);
    expect(envelopes(peer.channel('terminal'))).toEqual([
      { v: 1, ch: 'terminal', streamId: 'conv-a', seq: 1, t: expect.any(Number), payload: snapshotPayload },
    ]);
  });

  it('attaches when the terminal channel opens after the watch', async () => {
    const s = setup();
    const peer = await connected(s);
    peer.channel('control').open();
    peer.channel('control').onMessage.emit(viewerHello());
    peer.channel('control').onMessage.emit(viewerWatch(true));
    expect(s.terminal.attach).not.toHaveBeenCalled();
    peer.channel('terminal').open();
    expect(s.terminal.attach).toHaveBeenCalledTimes(1);
  });

  it('detaches on watch false, drops the old sink, and a new watch continues the seq', async () => {
    const rec = recordingTerminal();
    const s = setup({ terminalAttach: rec.attach });
    const peer = await negotiated(s);
    peer.channel('control').onMessage.emit(viewerWatch(true));
    await settle();
    rec.sinks[0]!.send(snapshotPayload);

    peer.channel('control').onMessage.emit(viewerWatch(false, 3));
    peer.channel('control').onMessage.emit(viewerWatch(false, 4));
    rec.sinks[0]!.send({ kind: 'output', data: 'stale' });
    expect(rec.detaches[0]).toHaveBeenCalledTimes(1);

    peer.channel('control').onMessage.emit(viewerWatch(true, 5));
    await settle();
    rec.sinks[1]!.send(snapshotPayload);

    expect(s.terminal.attach).toHaveBeenCalledTimes(2);
    expect(envelopes(peer.channel('terminal')).map((e) => [e.seq, e.payload])).toEqual([
      [1, snapshotPayload],
      [2, snapshotPayload],
    ]);
  });

  it('detaches an attach that resolves after the watch was turned off', async () => {
    let finish: (detach: () => void) => void = () => undefined;
    const s = setup({ terminalAttach: () => new Promise((resolve) => { finish = resolve; }) });
    const peer = await negotiated(s);
    peer.channel('control').onMessage.emit(viewerWatch(true));
    peer.channel('control').onMessage.emit(viewerWatch(false, 3));
    const detach = vi.fn();
    finish(detach);
    await settle();
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it('ignores a watch after a failed hello and a non-boolean watch', async () => {
    const s = setup();
    const peer = await connected(s);
    for (const channel of peer.channels) channel.open();
    peer.channel('control').onMessage.emit(viewerHello({ scopeKinds: [] }));
    peer.channel('control').onMessage.emit(viewerWatch(true));
    await settle();
    expect(s.terminal.attach).not.toHaveBeenCalled();

    const s2 = setup();
    const peer2 = await negotiated(s2);
    peer2.channel('control').onMessage.emit(viewerWatch('yes'));
    peer2.channel('control').onMessage.emit(viewerWatch(1, 3));
    await settle();
    expect(s2.terminal.attach).not.toHaveBeenCalled();
  });

  it('detaches the terminal when the viewer is kicked', async () => {
    const rec = recordingTerminal();
    const s = setup({ terminalAttach: rec.attach });
    const peer = await negotiated(s);
    peer.channel('control').onMessage.emit(viewerWatch(true));
    await settle();
    s.hub.remove(7);
    rec.sinks[0]!.send(snapshotPayload);
    expect(rec.detaches[0]).toHaveBeenCalledTimes(1);
    expect(peer.channel('terminal').sent).toEqual([]);
  });

  it('detaches the watch and closes the terminal bridge when the hub closes', async () => {
    const rec = recordingTerminal();
    const s = setup({ terminalAttach: rec.attach });
    const peer = await negotiated(s);
    peer.channel('control').onMessage.emit(viewerWatch(true));
    await settle();
    s.hub.close();
    expect(rec.detaches[0]).toHaveBeenCalledTimes(1);
    expect(s.terminal.close).toHaveBeenCalledTimes(1);
  });

  it('never attaches for a lobby viewer, who gets no peer', async () => {
    const s = setup();
    s.hub.admit(7);
    s.hub.onSnapshot(snapshot(participant(7, 'lobby')));
    await settle();
    expect(s.peers).toHaveLength(0);
    expect(s.terminal.attach).not.toHaveBeenCalled();
  });
});

function viewerControl(payload: Record<string, unknown>, seq = 2): string {
  return JSON.stringify({ v: 1, ch: 'control', streamId: 'conv-a', seq, t: 1, payload });
}

describe('PeerHub prompts at the approval gate (PAN-7885)', () => {
  const OWNER = { githubId: 1, login: 'owner', avatarUrl: 'https://a/1' };
  const SEVEN = { githubId: 7, login: 'user7', avatarUrl: 'https://a/7' };
  const contributor = (githubId: number): RoomParticipant => ({ ...participant(githubId, 'admitted'), contributor: true });

  /** One viewer with a negotiated hello: a contributor, or the controller. */
  async function guest(s: ReturnType<typeof setup>, as: 'contributor' | 'controller', ...others: RoomParticipant[]): Promise<FakePeer> {
    const me = as === 'contributor' ? contributor(7) : participant(7, 'admitted');
    for (const { githubId } of [me, ...others]) s.hub.admit(githubId);
    s.hub.onSnapshot(snapshot(me, ...others));
    await settle();
    s.hub.onIceServers([]);
    await settle();
    const peer = s.peers[0];
    if (!peer) throw new Error('no peer');
    peer.channel('control').open();
    peer.channel('control').onMessage.emit(viewerHello());
    if (as === 'controller') {
      s.hub.appoint(7);
      s.hub.onSnapshot({ ...snapshot(me, ...others), controllerGithubId: 7 });
    }
    return peer;
  }
  /** The two ways in which a guest sends a prompt. */
  const press = async (peer: FakePeer, as: 'contributor' | 'controller', text = 'Do it'): Promise<void> => {
    const payload = { kind: as === 'contributor' ? 'submit' : 'controller-send', clientId: 'c1', text };
    peer.channel('control').onMessage.emit(viewerControl(payload, 2));
    await settle();
  };
  const answers = (peer: FakePeer) => controlPayloads(peer).filter((p) => p['kind'] === 'submit-ack' || p['kind'] === 'command-ack');

  describe.each(['contributor', 'controller'] as const)('from a %s', (as) => {
    it('asks the gate, and queues nothing while the prompt waits', async () => {
      const s = setup({ admit: async () => 'waits' });
      const peer = await guest(s, as);
      await press(peer, as);
      expect(s.gate.admit).toHaveBeenCalledWith({ clientId: 'c1', source: as, writer: SEVEN, draft: null }, 'Do it', OWNER, expect.any(Function));
      expect(s.hub.queueView().items).toEqual([]);
      expect(answers(peer)).toEqual([as === 'contributor'
        ? { kind: 'submit-ack', clientId: 'c1', status: 'queued' }
        : { kind: 'command-ack', clientId: 'c1', status: 'accepted' }]);
      await press(peer, as);
      expect(s.gate.admit).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['refuses', async () => 'refused' as const, 'queue_full', 'queue_full'],
      ['throws', async () => { throw new Error('the database is locked'); }, 'delivery_refused', 'invalid_command'],
    ])('rejects the prompt when the gate %s', async (_case, admit, submitReason, commandReason) => {
      const s = setup({ admit });
      const peer = await guest(s, as);
      await press(peer, as);
      expect(answers(peer)).toEqual([as === 'contributor'
        ? { kind: 'submit-ack', clientId: 'c1', status: 'rejected', reason: submitReason }
        : { kind: 'command-ack', clientId: 'c1', status: 'rejected', reason: commandReason }]);
      expect(s.hub.queueView().items).toEqual([]);
      expect(s.queue.deliver).not.toHaveBeenCalled();
    });

    it('does not ask the gate for a prompt that breaks the rules', async () => {
      const s = setup();
      const peer = await guest(s, as);
      await press(peer, as, '/clear');
      expect(answers(peer)).toEqual([expect.objectContaining({ status: 'rejected', reason: 'invalid_prompt' })]);
      expect(s.gate.admit).not.toHaveBeenCalled();
    });

    it('queues nothing when the share ended while the gate was asked', async () => {
      let isThere = true;
      const s = setup({ admit: async (_prompt, _text, _owner, holds) => {
        s.hub.close();
        isThere = holds();
        return 'passed';
      } });
      const peer = await guest(s, as);
      await press(peer, as);
      expect(isThere).toBe(false);
      expect(s.hub.queueView().items).toEqual([]);
    });
  });

  it('hands the suggestion that a controller sends to the gate, and keeps it while the prompt waits', async () => {
    const s = setup({ admit: async () => 'waits' });
    const peer = await guest(s, 'controller', participant(8, 'admitted'));
    const eight = s.peers[1];
    if (!eight) throw new Error('no peer');
    eight.channel('control').open();
    eight.channel('control').onMessage.emit(viewerHello());
    eight.channel('drafts').onMessage.emit(viewerDraft({ text: 'my idea' }));
    peer.channel('control').onMessage.emit(viewerControl({ kind: 'controller-send', clientId: 'c1', text: 'my better idea', draftGithubId: 8 }, 2));
    await settle();
    const draft = { githubId: 8, login: 'user8', avatarUrl: 'https://a/8', text: 'my idea' };
    const prompt = { clientId: 'c1', source: 'controller', writer: SEVEN, draft } as const;
    expect(s.gate.admit).toHaveBeenCalledWith(prompt, 'my better idea', OWNER, expect.any(Function));
    expect(s.hub.draftsView()).toHaveLength(1);

    expect(s.hub.enqueueApproved(prompt, 'my better idea', null)).toEqual({ ok: true, position: 1 });
    expect(s.hub.queueView().items).toEqual([expect.objectContaining({ login: 'user8', text: 'my better idea' })]);
    expect(controlPayloads(eight)).toContainEqual({ kind: 'draft-sent' });
    expect(s.hub.draftsView()).toEqual([]);
  });

  it('keeps a suggestion that its author changed while the prompt waited', async () => {
    const s = setup();
    const peer = await guest(s, 'contributor');
    peer.channel('drafts').onMessage.emit(viewerDraft({ text: 'another idea' }));
    const draft = { ...SEVEN, text: 'my idea' };
    s.hub.enqueueApproved({ clientId: 'c1', source: 'controller', writer: { ...SEVEN, githubId: 8 }, draft }, 'my idea', null);
    expect(s.hub.draftsView().map(({ text }) => text)).toEqual(['another idea']);
    expect(controlPayloads(peer)).not.toContainEqual({ kind: 'draft-sent' });
  });

  it('says who may still send: nobody is known without a snapshot, and being offline is no reason', async () => {
    const s = setup();
    expect(s.hub.standingOf(7, 'contributor')).toBeNull();
    for (const id of [7, 8]) s.hub.admit(id);
    s.hub.onSnapshot(snapshot({ ...contributor(7), connected: false }, participant(8, 'admitted')));
    expect(s.hub.standingOf(7, 'contributor')).toBe(true);
    expect(s.hub.standingOf(8, 'contributor')).toBe(false);
    expect(s.hub.standingOf(8, 'controller')).toBe(true);
    expect(s.hub.standingOf(9, 'controller')).toBe(false);
    s.hub.remove(7);
    expect(s.hub.standingOf(7, 'contributor')).toBe(false);
  });

  it('tells a guest again after every hello, right after the identity, and no other guest', async () => {
    const row = { clientId: 'c1', state: 'waits', text: 'It waits.', excerpt: 'Do it' } as const;
    const s = setup({ statuses: (githubId) => (githubId === 7 ? [row, { ...row, clientId: 'c0', state: 'ended' }] : []) });
    const kinds = (peer: FakePeer) => peer.channel('control').sent.map((data) => JSON.parse(data).payload)
      .filter((p) => p.kind === 'identity' || p.kind === 'prompt-status').map((p) => p.clientId ?? p.kind);
    const first = await guest(s, 'contributor', participant(8, 'admitted'));
    s.peers[1]?.channel('control').open();
    s.peers[1]?.channel('control').onMessage.emit(viewerHello());
    expect(kinds(first)).toEqual(['identity', 'c1', 'c0']);
    expect(kinds(s.peers[1] as FakePeer)).toEqual(['identity']);

    s.hub.onSnapshot(snapshot({ ...contributor(7), connected: false }));
    s.hub.onSnapshot(snapshot(contributor(7)));
    await settle();
    const again = s.peers.at(-1) as FakePeer;
    expect(again).not.toBe(first);
    again.channel('control').open();
    again.channel('control').onMessage.emit(viewerHello());
    expect(kinds(again)).toEqual(['identity', 'c1', 'c0']);
  });

  it('goes on without the list when it cannot be read', async () => {
    const s = setup({ statuses: () => { throw new Error('the database is locked'); } });
    const peer = await guest(s, 'contributor');
    await press(peer, 'contributor');
    expect(answers(peer)).toEqual([expect.objectContaining({ status: 'queued' })]);
  });

  it('tells only the writer what became of a prompt, and an older viewer that it was refused', async () => {
    const s = setup({ admit: async () => 'waits' });
    const peer = await guest(s, 'contributor', participant(8, 'admitted'));
    const other = s.peers[1];
    if (!other) throw new Error('no peer');
    other.channel('control').open();
    other.channel('control').onMessage.emit(viewerHello());
    await press(peer, 'contributor');
    const prompt = { clientId: 'c1', source: 'contributor', writer: SEVEN, draft: null } as const;
    s.hub.tellWriter(prompt, { state: 'waits', text: 'It waits.', excerpt: 'Do it' });
    s.hub.tellWriter(prompt, { state: 'ended', text: 'Owner declined.', excerpt: 'Do it' });
    expect(controlPayloads(peer).slice(1)).toEqual([
      { kind: 'prompt-status', clientId: 'c1', state: 'waits', text: 'It waits.', excerpt: 'Do it' },
      { kind: 'submit-ack', clientId: 'c1', status: 'rejected', reason: 'delivery_refused' },
      { kind: 'prompt-status', clientId: 'c1', state: 'ended', text: 'Owner declined.', excerpt: 'Do it' },
    ]);
    expect(controlPayloads(other)).toEqual([]);
  });
});

describe('PeerHub delivery of an approved prompt (PAN-8439)', () => {
  const SEVEN = { githubId: 7, login: 'user7', avatarUrl: 'https://a/7' };
  const contributor = (connected: boolean): RoomParticipant => ({ ...participant(7, 'admitted', connected), contributor: true });
  const prompt = { clientId: 'c1', source: 'contributor', writer: SEVEN, draft: null } as const;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A contributor, with a negotiated page or away. */
  async function room(status: number, isThere: boolean) {
    const s = setup({ queue: { deliver: async () => ({ status, body: {} }) } });
    s.hub.admit(7);
    s.hub.onSnapshot(snapshot(contributor(isThere)));
    await settle();
    let peer: FakePeer | null = null;
    if (isThere) {
      s.hub.onIceServers([]);
      await settle();
      peer = s.peers[0] ?? null;
      peer?.channel('control').open();
      peer?.channel('control').onMessage.emit(viewerHello());
    }
    return { s, acks: () => (peer === null ? [] : controlPayloads(peer).filter((p) => p['kind'] === 'submit-ack')) };
  }

  it.each([
    [400, 'delivery_refused'],
    [500, 'delivery_unknown'],
  ] as const)('calls back after an answer with %i, with and without a connected guest', async (status, reason) => {
    for (const isThere of [true, false]) {
      const { s, acks } = await room(status, isThere);
      const onFailed = vi.fn();
      s.hub.enqueueApproved(prompt, 'Do it', null, onFailed);
      await vi.advanceTimersByTimeAsync(QUEUE_TICK_MS);
      expect(onFailed).toHaveBeenCalledExactlyOnceWith(reason);
      expect(acks()).toEqual(isThere ? [{ kind: 'submit-ack', clientId: 'c1', status: 'rejected', reason }] : []);
    }
  });

  it('does not call back when the prompt is delivered', async () => {
    const { s, acks } = await room(200, true);
    const onFailed = vi.fn();
    s.hub.enqueueApproved(prompt, 'Do it', null, onFailed);
    await vi.advanceTimersByTimeAsync(QUEUE_TICK_MS);
    expect(s.queue.deliver).toHaveBeenCalledTimes(1);
    expect(onFailed).not.toHaveBeenCalled();
    expect(acks()).toEqual([{ kind: 'submit-ack', clientId: 'c1', status: 'sent' }]);
  });

  it.each([true, false])('calls back when the grant is lost before the delivery (guest connected: %s)', async (isThere) => {
    const { s, acks } = await room(200, isThere);
    const onFailed = vi.fn();
    s.hub.enqueueApproved(prompt, 'Do it', null, onFailed);
    s.hub.onSnapshot(snapshot(participant(7, 'admitted', isThere)));
    expect(onFailed).toHaveBeenCalledExactlyOnceWith('grant_revoked');
    expect(acks()).toEqual(isThere ? [{ kind: 'submit-ack', clientId: 'c1', status: 'rejected', reason: 'grant_revoked' }] : []);
    expect(s.queue.deliver).not.toHaveBeenCalled();
  });
});

describe('PeerHub controller handoff (PAN-4478)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const B = 100;
  const C = 200;

  function withController(controllerGithubId: number, ...participants: RoomParticipant[]): RoomSnapshot {
    return { ...snapshot(...participants), controllerGithubId };
  }

  /** Admits B, brings its peer up with control and presence open, and negotiates its hello. */
  async function viewerB(s: ReturnType<typeof setup>): Promise<FakePeer> {
    const peer = await connected(s, B);
    peer.channel('control').open();
    peer.channel('presence').open();
    peer.channel('control').onMessage.emit(viewerHello());
    await settle();
    return peer;
  }

  /** Appoints B and delivers the snapshot that confirms it, with `others` listed after B. */
  function handTo(s: ReturnType<typeof setup>, ...others: RoomParticipant[]): void {
    s.hub.appoint(B);
    s.hub.onSnapshot(withController(B, participant(B, 'admitted'), ...others));
  }

  let seq = 2;
  beforeEach(() => {
    seq = 2;
  });
  const send = (peer: FakePeer, payload: Record<string, unknown>) => peer.channel('control').onMessage.emit(viewerControl(payload, seq++));
  const acks = (peer: FakePeer) => controlPayloads(peer).filter((p) => p['kind'] === 'command-ack');
  const lastPresence = (peer: FakePeer) => envelopes(peer.channel('presence')).at(-1)?.payload as { controllerGithubId: number };

  it("sends identity with the peer's own id right after the hello, before presence", async () => {
    const s = setup();
    const peer = await connected(s, B);
    peer.channel('control').open();
    peer.channel('presence').open();
    expect(peer.channel('presence').sent).toEqual([]);
    peer.channel('control').onMessage.emit(viewerHello());
    await settle();
    expect(envelopes(peer.channel('control')).map((e) => [e.seq, e.payload])).toEqual([
      [1, { kind: 'hello', hello: { v: 1, scopeKinds: ['conversation', 'timelapse'], scope } }],
      [2, { kind: 'identity', githubId: B }],
    ]);
    expect(peer.channel('presence').sent).toHaveLength(1);
  });

  it('rejects a command from a viewer who is not the controller with not_controller and sends no frame', async () => {
    const s = setup();
    const peer = await viewerB(s);
    const before = s.frames.length;
    send(peer, { kind: 'command', clientId: 'k1', command: { type: 'kick', githubId: C } });
    expect(acks(peer)).toEqual([{ kind: 'command-ack', clientId: 'k1', status: 'rejected', reason: 'not_controller' }]);
    expect(s.frames).toHaveLength(before);
  });

  it('the handoff chain: appoint B, B admits C over control, C gets a peer, the data owner reclaims, B\'s next command is rejected', async () => {
    const s = setup();
    const b = await viewerB(s);
    handTo(s, participant(C, 'lobby'));
    expect(s.hub.controllerGithubId()).toBe(B);
    expect(lastPresence(b).controllerGithubId).toBe(B);

    send(b, { kind: 'command', clientId: 'a1', command: { type: 'admit', githubId: C } });
    expect(s.frames.at(-1)).toEqual({ type: 'admit', githubId: C });
    expect(acks(b)).toEqual([{ kind: 'command-ack', clientId: 'a1', status: 'accepted' }]);
    expect(s.hub.isHostAdmitted(C)).toBe(true);

    s.hub.onSnapshot(withController(B, participant(B, 'admitted'), participant(C, 'admitted')));
    await settle();
    if (s.ofType('ice-servers').length > 0 && s.peers.length === 1) s.hub.onIceServers([]);
    await settle();
    expect(s.hub.peerCount()).toBe(2);
    expect(s.peers.length).toBe(2);

    s.hub.appoint(1);
    expect(lastPresence(b).controllerGithubId).toBe(1);
    expect(s.hub.controllerGithubId()).toBe(1);

    const before = s.frames.length;
    send(b, { kind: 'command', clientId: 'k1', command: { type: 'kick', githubId: C } });
    expect(acks(b).at(-1)).toEqual({ kind: 'command-ack', clientId: 'k1', status: 'rejected', reason: 'not_controller' });
    expect(s.frames).toHaveLength(before);
  });

  it('treats a snapshot controller the host never appointed as the data owner (NFR-1)', async () => {
    const s = setup();
    const b = await viewerB(s);
    s.hub.onSnapshot(withController(B, participant(B, 'admitted'), participant(C, 'lobby')));
    expect(s.hub.controllerGithubId()).toBe(1);
    expect(lastPresence(b).controllerGithubId).toBe(1);
    const before = s.frames.length;
    send(b, { kind: 'command', clientId: 'a1', command: { type: 'admit', githubId: C } });
    expect(acks(b)).toEqual([{ kind: 'command-ack', clientId: 'a1', status: 'rejected', reason: 'not_controller' }]);
    expect(s.frames).toHaveLength(before);
  });

  it('refuses a self target with invalid_target', async () => {
    const s = setup();
    const b = await viewerB(s);
    handTo(s);
    send(b, { kind: 'command', clientId: 'x1', command: { type: 'kick', githubId: B } });
    expect(acks(b)).toEqual([{ kind: 'command-ack', clientId: 'x1', status: 'rejected', reason: 'invalid_target' }]);
  });

  it('refuses an unlisted target and a lobby set-controller target with unknown_participant', async () => {
    const s = setup();
    const b = await viewerB(s);
    handTo(s, participant(C, 'lobby'));
    send(b, { kind: 'command', clientId: 'x1', command: { type: 'kick', githubId: 999 } });
    send(b, { kind: 'command', clientId: 'x2', command: { type: 'set-controller', githubId: C } });
    expect(acks(b).map((a) => a['reason'])).toEqual(['unknown_participant', 'unknown_participant']);
  });

  it('refuses unrevoke and a malformed command with invalid_command', async () => {
    const s = setup();
    const b = await viewerB(s);
    handTo(s, participant(C, 'admitted'));
    const before = s.frames.length;
    send(b, { kind: 'command', clientId: 'x1', command: { type: 'unrevoke', githubId: C } });
    send(b, { kind: 'command', clientId: 'x2', command: { type: 'kick', githubId: 'two' } });
    send(b, { kind: 'command', clientId: 'x3' });
    expect(acks(b).map((a) => a['reason'])).toEqual(['invalid_command', 'invalid_command', 'invalid_command']);
    expect(s.frames).toHaveLength(before);
  });

  it('refuses with not_connected when the host socket cannot send', async () => {
    let canSend = true;
    const s = setup({ sendFrame: () => canSend });
    const b = await viewerB(s);
    handTo(s, participant(C, 'lobby'));
    canSend = false;
    send(b, { kind: 'command', clientId: 'x1', command: { type: 'admit', githubId: C } });
    expect(acks(b)).toEqual([{ kind: 'command-ack', clientId: 'x1', status: 'rejected', reason: 'not_connected' }]);
    expect(s.hub.isHostAdmitted(C)).toBe(false);
  });

  it('ignores a command with a bad client id or before the hello', async () => {
    const s = setup();
    const peer = await connected(s, B);
    peer.channel('control').open();
    send(peer, { kind: 'command', clientId: 'early', command: { type: 'kick', githubId: C } });
    peer.channel('control').onMessage.emit(viewerHello());
    handTo(s, participant(C, 'admitted'));
    send(peer, { kind: 'command', clientId: 'a b', command: { type: 'kick', githubId: C } });
    expect(acks(peer)).toEqual([]);
  });

  it('rebuilds the relayed frame from known keys only (NFR-3)', async () => {
    const s = setup();
    const b = await viewerB(s);
    handTo(s, participant(C, 'admitted'));
    send(b, { kind: 'command', clientId: 'c1', command: { type: 'set-contributor', githubId: C, contributor: true, admin: true } });
    expect(s.frames.at(-1)).toEqual({ type: 'set-contributor', githubId: C, contributor: true });
  });

  it('queues a controller-send credited to the viewer-controller and acks its position', async () => {
    const s = setup({ queue: { activity: async () => ({ working: true, lastMessageId: null }) } });
    const b = await viewerB(s);
    handTo(s);
    send(b, { kind: 'controller-send', clientId: 's1', text: 'Run the tests' });
    await settle();
    expect(acks(b)).toEqual([{ kind: 'command-ack', clientId: 's1', status: 'accepted', position: 1 }]);
    expect(s.hub.queueView().items).toEqual([
      expect.objectContaining({ login: `user${B}`, source: 'controller', text: 'Run the tests' }),
    ]);
  });

  it('rejects a controller-send from a non-controller, a bad prompt and a bad draft id', async () => {
    const s = setup();
    const b = await viewerB(s);
    send(b, { kind: 'controller-send', clientId: 's1', text: 'Not yet' });
    handTo(s);
    send(b, { kind: 'controller-send', clientId: 's2', text: '/clear' });
    send(b, { kind: 'controller-send', clientId: 's3', text: 5 });
    send(b, { kind: 'controller-send', clientId: 's4', text: 'ok', draftGithubId: -1 });
    expect(acks(b).map((a) => a['reason'])).toEqual(['not_controller', 'invalid_prompt', 'invalid_prompt', 'invalid_command']);
    expect(s.hub.queueView().items).toEqual([]);
  });

  it('keeps showing the old controller until the snapshot confirms a handoff (D-9)', async () => {
    const s = setup();
    const b = await viewerB(s);
    s.hub.admit(C);
    s.hub.onSnapshot(snapshot(participant(B, 'admitted'), participant(C, 'admitted')));
    expect(lastPresence(b).controllerGithubId).toBe(1);
    const sentBefore = b.channel('presence').sent.length;
    s.hub.appoint(B);
    expect(b.channel('presence').sent).toHaveLength(sentBefore);
    s.hub.onSnapshot(withController(B, participant(B, 'admitted'), participant(C, 'admitted')));
    expect(lastPresence(b).controllerGithubId).toBe(B);
  });

  it('a snapshot that drops the appointed viewer from the admitted set clears the appointment', async () => {
    const s = setup();
    await viewerB(s);
    handTo(s);
    expect(s.hub.controllerGithubId()).toBe(B);
    s.hub.onSnapshot(withController(B, participant(B, 'lobby')));
    s.hub.onSnapshot(withController(B, participant(B, 'admitted')));
    expect(s.hub.controllerGithubId()).toBe(1);
  });
});
