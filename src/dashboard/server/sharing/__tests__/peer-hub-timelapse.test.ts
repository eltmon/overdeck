/**
 * PAN-6708 WI-11: a timelapse share's PeerHub sends the timelapse source's payloads on the sixth
 * channel once the hello negotiates, answers an oversized payload with `unavailable too_large`, and
 * stays read-only (D14): no prompts, no controller sends, no drafts, no terminal. A conversation
 * share never touches the timelapse source. Fakes copied from peer-hub.test.ts.
 */
import {
  SHARE_MAX_ENVELOPE_CHARS,
  type HostFrame,
  type RoomParticipant,
  type RoomSnapshot,
  type ShareScope,
  type SharedEnvelope,
  type TimelapseSharePayload,
} from '@overdeck/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PeerHub, type HubDataChannel, type HubPeerConnection, type PeerHubDeps, type TimelapseSink } from '../peer-hub.js';

const TIMELAPSE: ShareScope = { kind: 'timelapse', targetId: 'project:alpha' };
const CONVERSATION: ShareScope = { kind: 'conversation', conversationId: 'conv-a' };

type Listener<T extends unknown[]> = (...args: T) => void;

class Emitter<T extends unknown[]> {
  private readonly listeners = new Set<Listener<T>>();
  readonly subscribe = (listener: Listener<T>) => {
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
  readonly bufferedAmountLow = new Emitter<[]>();
  readonly onMessage = new Emitter<[string | Buffer]>();
  readonly stateChanged = new Emitter<[string]>();
  constructor(readonly label: string) {}
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {}
  open(): void {
    this.readyState = 'open';
    this.stateChanged.emit('open');
  }
}

class FakePeer implements HubPeerConnection {
  readonly channels: FakeChannel[] = [];
  localDescription: { sdp: string } | null = null;
  readonly onIceCandidate = new Emitter<[{ toJSON(): { candidate?: string } } | undefined]>();
  readonly connectionStateChange = new Emitter<[string]>();
  createDataChannel(label: string): FakeChannel {
    const channel = new FakeChannel(label);
    this.channels.push(channel);
    return channel;
  }
  async createOffer() {
    return { type: 'offer', sdp: 'offer-sdp' };
  }
  async setLocalDescription(description: { type: string; sdp: string }) {
    this.localDescription = { sdp: description.sdp };
  }
  async setRemoteDescription() {}
  async addIceCandidate() {}
  async close() {}
  channel(label: string): FakeChannel {
    const channel = this.channels.find((c) => c.label === label);
    if (!channel) throw new Error(`no channel ${label}`);
    return channel;
  }
}

function participant(githubId: number, contributor = false): RoomParticipant {
  return { githubId, login: `user${githubId}`, avatarUrl: `https://a/${githubId}`, state: 'admitted', contributor, connected: true };
}

function snapshot(scope: ShareScope, ...participants: RoomParticipant[]): RoomSnapshot {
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

const hubs: PeerHub[] = [];
afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
});

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function setup(scope: ShareScope, sendPayloads: (sink: TimelapseSink) => void = () => undefined) {
  const peers: FakePeer[] = [];
  const timelapse = {
    attach: vi.fn(async (sink: TimelapseSink) => {
      sendPayloads(sink);
      return () => undefined;
    }),
    close: vi.fn(),
  };
  const queue = {
    deliver: vi.fn(async () => ({ status: 200, body: {} })),
    activity: vi.fn(async () => ({ working: false, lastMessageId: null })),
    now: () => Date.now(),
  };
  const terminal = { attach: vi.fn(async () => () => undefined), close: vi.fn() };
  const bridge = { attach: vi.fn(async () => () => undefined), expectAuthor: vi.fn(() => () => undefined), close: vi.fn() };
  const deps: PeerHubDeps = {
    createPeerConnection: () => {
      const peer = new FakePeer();
      peers.push(peer);
      return peer;
    },
    bridge,
    gate: { admit: async () => 'passed', statuses: () => [] },
    queue,
    terminal,
    timelapse,
    streamLabel: async () => 'Timelapse · Alpha',
    now: () => Date.now(),
  };
  const frames: HostFrame[] = [];
  const hub = new PeerHub({ shortCode: 'ABC123', scope, sendFrame: (frame) => (frames.push(frame), true) }, deps);
  hubs.push(hub);
  return { hub, peers, timelapse, queue, terminal, bridge };
}

async function connected(s: ReturnType<typeof setup>, scope: ShareScope, contributor = false): Promise<FakePeer> {
  s.hub.admit(7);
  s.hub.onSnapshot(snapshot(scope, participant(7, contributor)));
  await settle();
  s.hub.onIceServers([]);
  await settle();
  const peer = s.peers.at(-1);
  if (!peer) throw new Error('no peer');
  for (const channel of peer.channels) channel.open();
  return peer;
}

function envelope(scope: ShareScope, ch: string, seq: number, payload: unknown): string {
  const streamId = scope.kind === 'conversation' ? scope.conversationId : scope.targetId;
  return JSON.stringify({ v: 1, ch, streamId, seq, t: 1, payload });
}

function hello(scope: ShareScope): string {
  return envelope(scope, 'control', 1, { kind: 'hello', hello: { v: 1, scopeKinds: ['conversation', 'timelapse'], scope } });
}

const payloads = (channel: FakeChannel) => channel.sent.map((part) => (JSON.parse(part) as SharedEnvelope).payload);

const DATA: TimelapseSharePayload = { kind: 'data', title: 'Timelapse · Alpha', headSha: 'abcdef1', forkT: null, data: { schemaVersion: 1, events: [] } };

describe('PeerHub timelapse share (PAN-6708)', () => {
  it('sends the source payload on timelapse only after the hello negotiates', async () => {
    const s = setup(TIMELAPSE, (sink) => sink.send(DATA));
    const peer = await connected(s, TIMELAPSE);
    await settle();
    expect(s.timelapse.attach).not.toHaveBeenCalled();
    expect(peer.channel('timelapse').sent).toEqual([]);
    peer.channel('control').onMessage.emit(hello(TIMELAPSE));
    await settle();
    expect(s.timelapse.attach).toHaveBeenCalledTimes(1);
    const sent = peer.channel('timelapse').sent.map((part) => JSON.parse(part) as SharedEnvelope);
    expect(sent).toEqual([{ v: 1, ch: 'timelapse', streamId: 'project:alpha', seq: 1, t: expect.any(Number), payload: DATA }]);
  });

  it('answers an oversized payload with unavailable too_large', async () => {
    const huge: TimelapseSharePayload = { ...DATA, data: { blob: 'x'.repeat(SHARE_MAX_ENVELOPE_CHARS) } };
    const s = setup(TIMELAPSE, (sink) => sink.send(huge));
    const peer = await connected(s, TIMELAPSE);
    peer.channel('control').onMessage.emit(hello(TIMELAPSE));
    await settle();
    expect(payloads(peer.channel('timelapse'))).toEqual([{ kind: 'unavailable', reason: 'too_large' }]);
  });

  it('refuses submits and controller sends', async () => {
    const s = setup(TIMELAPSE);
    const peer = await connected(s, TIMELAPSE, true);
    const control = peer.channel('control');
    control.onMessage.emit(hello(TIMELAPSE));
    await settle();
    control.onMessage.emit(envelope(TIMELAPSE, 'control', 2, { kind: 'submit', clientId: 'c1', text: 'run it' }));
    control.onMessage.emit(envelope(TIMELAPSE, 'control', 3, { kind: 'controller-send', clientId: 'c2', text: 'run it' }));
    await settle();
    const acks = payloads(control).filter((p) => (p as { kind: string }).kind.endsWith('-ack'));
    expect(acks).toEqual([
      { kind: 'submit-ack', clientId: 'c1', status: 'rejected', reason: 'not_contributor' },
      { kind: 'command-ack', clientId: 'c2', status: 'rejected', reason: 'invalid_command' },
    ]);
    expect(s.queue.deliver).not.toHaveBeenCalled();
    expect(s.hub.queueView().items).toEqual([]);
  });

  it('ignores drafts and terminal watches, and never attaches the conversation bridge', async () => {
    const s = setup(TIMELAPSE);
    const peer = await connected(s, TIMELAPSE, true);
    peer.channel('control').onMessage.emit(hello(TIMELAPSE));
    await settle();
    peer.channel('drafts').onMessage.emit(envelope(TIMELAPSE, 'drafts', 1, { text: 'a draft' }));
    peer.channel('control').onMessage.emit(envelope(TIMELAPSE, 'control', 2, { kind: 'terminal-watch', watch: true }));
    await settle();
    expect(s.hub.draftsView()).toEqual([]);
    expect(s.terminal.attach).not.toHaveBeenCalled();
    expect(s.bridge.attach).not.toHaveBeenCalled();
    expect(peer.channel('conversation').sent).toEqual([]);
  });

  it('sends presence with a timelapse stream and no queue fields', async () => {
    const s = setup(TIMELAPSE);
    const peer = await connected(s, TIMELAPSE);
    peer.channel('control').onMessage.emit(hello(TIMELAPSE));
    await settle();
    const [presence] = payloads(peer.channel('presence')) as Array<{ streams: unknown[] }>;
    expect(presence?.streams).toEqual([{ streamId: 'project:alpha', label: 'Timelapse · Alpha', kind: 'timelapse' }]);
  });

  it('closes the source with the hub', () => {
    const s = setup(TIMELAPSE);
    s.hub.close();
    expect(s.timelapse.close).toHaveBeenCalledTimes(1);
  });

  it('never attaches the timelapse source for a conversation share (NFR-5)', async () => {
    const s = setup(CONVERSATION, (sink) => sink.send(DATA));
    const peer = await connected(s, CONVERSATION);
    peer.channel('control').onMessage.emit(hello(CONVERSATION));
    await settle();
    expect(s.timelapse.attach).not.toHaveBeenCalled();
    expect(peer.channel('timelapse').sent).toEqual([]);
    expect(s.bridge.attach).toHaveBeenCalledTimes(1);
    const [presence] = payloads(peer.channel('presence')) as Array<{ streams: Array<{ kind: string }> }>;
    expect(presence?.streams[0]?.kind).toBe('conversation');
  });
});
