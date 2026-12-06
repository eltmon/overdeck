/**
 * Two in-process RtcTransports joined by an in-memory signalling hub, connecting over loopback host
 * candidates (PAN-2356 WI-10). Real timers: the subject is real UDP I/O, so no faked clock gates it.
 */
import { randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChannelOpenError } from '@overdeck/anywhere-channel';
import type { SignalData } from '@overdeck/contracts';
import { Candidate, RTCPeerConnection } from 'werift';

import {
  CandidateTally,
  candidateKind,
  isNoRelayCandidate,
  MAX_EARLY_CANDIDATES,
  RtcDialAbortedError,
  type RtcPurpose,
  type RtcSignalingPort,
  RtcTransport,
} from '../rtc-transport.js';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';

type SignalHandler = (from: string, session: string, purpose: RtcPurpose, relay: boolean, data: SignalData) => void;

/** Delivers each signal on a later turn, stamping `from` the way the directory does. */
function hub() {
  const handlers = new Map<string, Set<SignalHandler>>();
  /** The `relay` argument of every `iceServers` call, in order. */
  const iceRelays: boolean[] = [];
  /** Every frame sent through the hub, in order. */
  const sent: Array<{ from: string; to: string; session: string; data: SignalData }> = [];
  /** Hand a frame straight to `to`'s handlers, as the directory would. */
  const deliver = (to: string, from: string, session: string, purpose: RtcPurpose, relay: boolean, data: SignalData): void => {
    for (const handler of handlers.get(to) ?? []) handler(from, session, purpose, relay, data);
  };
  const port = (self: string, iceServers?: RtcSignalingPort['iceServers']): RtcSignalingPort => ({
    send(to, session, purpose, relay, data) {
      sent.push({ from: self, to, session, data });
      setImmediate(() => {
        for (const handler of handlers.get(to) ?? []) handler(self, session, purpose, relay, data);
      });
    },
    onSignal(handler) {
      let set = handlers.get(self);
      if (!set) handlers.set(self, (set = new Set()));
      set.add(handler);
      return () => set.delete(handler);
    },
    iceServers: iceServers ?? (async (relay) => {
      iceRelays.push(relay);
      return [];
    }),
  });
  return { port, iceRelays, sent, deliver };
}

function readBytes(stream: Duplex, count: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.byteLength;
      if (total >= count) {
        stream.off('data', onData);
        resolve(Buffer.concat(chunks));
      }
    };
    stream.on('data', onData);
    stream.once('error', reject);
  });
}

const transports: RtcTransport[] = [];
afterEach(() => {
  for (const t of transports.splice(0)) t.close();
});

function pair() {
  const h = hub();
  const incoming: Array<{ raw: Duplex; purpose: RtcPurpose; from: string; relay: boolean }> = [];
  const waiters: Array<() => void> = [];
  const a = new RtcTransport(h.port(A), () => undefined);
  const b = new RtcTransport(h.port(B), (raw, purpose, from, relay) => {
    incoming.push({ raw, purpose, from, relay });
    for (const w of waiters.splice(0)) w();
  });
  transports.push(a, b);
  const nextIncoming = async (index: number) => {
    while (incoming.length <= index) await new Promise<void>((resolve) => waiters.push(resolve));
    return incoming[index]!;
  };
  return { a, b, nextIncoming };
}

describe('RtcTransport (PAN-2356 WI-10)', () => {
  it('dials a peer and round-trips 10 bytes over the data channel', async () => {
    const { a, nextIncoming } = pair();
    const raw = await a.dial(B, { relay: false, purpose: 'link', signal: new AbortController().signal });
    const accepted = await nextIncoming(0);
    expect(accepted).toMatchObject({ purpose: 'link', from: A, relay: false });
    expect((raw as Duplex & { remoteAddress: string }).remoteAddress).toBe('rtc:0000000000004000');

    const ping = Buffer.from('0123456789');
    raw.write(ping);
    expect(await readBytes(accepted.raw, 10)).toEqual(ping);
    accepted.raw.write(Buffer.from('9876543210'));
    expect((await readBytes(raw, 10)).toString()).toBe('9876543210');
  }, 20_000);

  // A relay dial would reach a real TURN server, so only the direct branch is dialled here; the relay
  // list itself is covered by relay-ice-servers.test.ts.
  it('asks both ends for the direct list on a direct dial and still connects', async () => {
    const h = hub();
    const incoming: Duplex[] = [];
    const a = new RtcTransport(h.port(A), () => undefined);
    const b = new RtcTransport(h.port(B), (raw) => incoming.push(raw));
    transports.push(a, b);
    const raw = await a.dial(B, { relay: false, purpose: 'link', signal: new AbortController().signal });
    while (incoming.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.iceRelays).toEqual([false, false]);
    raw.write(Buffer.from('direct'));
    expect((await readBytes(incoming[0]!, 6)).toString()).toBe('direct');
  }, 20_000);

  it('carries 1 MiB written in one write intact in under 5 s', async () => {
    const { a, nextIncoming } = pair();
    const raw = await a.dial(B, { relay: false, purpose: 'link', signal: new AbortController().signal });
    const accepted = await nextIncoming(0);
    const payload = randomBytes(1024 * 1024);
    const started = Date.now();
    const received = readBytes(accepted.raw, payload.byteLength);
    raw.write(payload);
    const got = await received;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(got.equals(payload)).toBe(true);
  }, 20_000);

  it('shares one peer connection between two dials to the same peer', async () => {
    const { a, b, nextIncoming } = pair();
    const signal = new AbortController().signal;
    const [one, two] = await Promise.all([
      a.dial(B, { relay: false, purpose: 'link', signal }),
      a.dial(B, { relay: false, purpose: 'link', signal }),
    ]);
    await nextIncoming(1);
    expect(a.peerConnectionCount()).toBe(1);
    expect(b.peerConnectionCount()).toBe(1);
    expect(one).not.toBe(two);
    expect(one.destroyed || two.destroyed).toBe(false);
  }, 20_000);

  it('lets the responder dial back over the same connection, and the initiator accepts it', async () => {
    const h = hub();
    const incomingA: Duplex[] = [];
    const incomingB: Duplex[] = [];
    const a = new RtcTransport(h.port(A), (raw) => incomingA.push(raw));
    const b = new RtcTransport(h.port(B), (raw) => incomingB.push(raw));
    transports.push(a, b);
    const signal = new AbortController().signal;
    await a.dial(B, { relay: false, purpose: 'link', signal });
    while (incomingB.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    // B now holds A's connection as its responder entry; dialing A reuses it.
    const back = await b.dial(A, { relay: false, purpose: 'link', signal });
    while (incomingA.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(a.peerConnectionCount()).toBe(1);
    expect(b.peerConnectionCount()).toBe(1);
    back.write(Buffer.from('hello A'));
    expect((await readBytes(incomingA[0]!, 7)).toString()).toBe('hello A');
  }, 20_000);

  it('rejects a dial whose signal aborts before the connection opens', async () => {
    const { a } = pair();
    const controller = new AbortController();
    const dial = a.dial(B, { relay: false, purpose: 'link', signal: controller.signal });
    controller.abort();
    await expect(dial).rejects.toBeInstanceOf(RtcDialAbortedError);
    expect(a.peerConnectionCount()).toBe(0);
  }, 20_000);

  it('names the route in an aborted dial', async () => {
    const { a } = pair();
    const direct = new AbortController();
    const directDial = a.dial(B, { relay: false, purpose: 'link', signal: direct.signal });
    direct.abort();
    await expect(directDial).rejects.toMatchObject({ message: 'direct connection aborted' });

    const relay = new AbortController();
    const relayDial = a.dial(B, { relay: true, purpose: 'link', signal: relay.signal });
    relay.abort();
    await expect(relayDial).rejects.toMatchObject({ message: 'relay connection aborted' });
  }, 20_000);

  it('ends the far side when one side destroys its stream', async () => {
    const { a, nextIncoming } = pair();
    const raw = await a.dial(B, { relay: false, purpose: 'link', signal: new AbortController().signal });
    const accepted = await nextIncoming(0);
    const closed = new Promise<void>((resolve) => accepted.raw.once('close', () => resolve()));
    raw.destroy();
    await closed;
    expect(accepted.raw.destroyed).toBe(true);
  }, 20_000);

  it('names the relay route when a relay connection closes before it opens', async () => {
    const h = hub();
    const a = new RtcTransport(h.port(A), () => undefined);
    transports.push(a);
    const dial = a.dial(B, { relay: true, purpose: 'link', signal: new AbortController().signal }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(h.sent.some((frame) => frame.from === A && frame.data.sdp?.type === 'offer')).toBe(true));
    const offer = h.sent.find((frame) => frame.from === A && frame.data.sdp?.type === 'offer')!;
    a.abortSession(offer.session);
    const error = await dial;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/^relay /);
    expect((error as Error).message.startsWith('direct')).toBe(false);
  }, 20_000);

  it('names the route when the ICE server request fails', async () => {
    const h = hub();
    const failingPort = { ...h.port(A), iceServers: async () => { throw new Error('the directory did not answer the ICE server request'); } };
    const a = new RtcTransport(failingPort, () => undefined);
    transports.push(a);
    const dial = a.dial(B, { relay: true, purpose: 'link', signal: new AbortController().signal });
    await expect(dial).rejects.toMatchObject({ message: 'relay connection: the directory did not answer the ICE server request' });

    const channelOpenPort = { ...h.port(A), iceServers: async () => { throw new ChannelOpenError('unreachable', 'x', { cause: 'c' }); } };
    const a2 = new RtcTransport(channelOpenPort, () => undefined);
    transports.push(a2);
    const dial2 = a2.dial(B, { relay: true, purpose: 'link', signal: new AbortController().signal });
    await expect(dial2).rejects.toBeInstanceOf(ChannelOpenError);
    await expect(dial2).rejects.toMatchObject({ code: 'unreachable', message: 'relay connection: x', detail: { cause: 'c' } });
  }, 20_000);
});

describe('RtcTransport diagnostics (PAN-5018 FR-6)', () => {
  const C = 'cccccccc-0000-4000-8000-00000000000c';

  function loggedPair(bIceServers?: RtcSignalingPort['iceServers']) {
    const h = hub();
    const aLogs = { log: vi.fn(), debug: vi.fn() };
    const bLogs = { log: vi.fn(), debug: vi.fn() };
    const incoming: Duplex[] = [];
    const a = new RtcTransport(h.port(A), () => undefined, aLogs);
    const b = new RtcTransport(h.port(B, bIceServers), (raw) => incoming.push(raw), bLogs);
    transports.push(a, b);
    const lines = (logs: { log: ReturnType<typeof vi.fn>; debug: ReturnType<typeof vi.fn> }): string[] =>
      [...logs.log.mock.calls, ...logs.debug.mock.calls].map(([line]) => line as string);
    return { h, a, b, aLogs, bLogs, incoming, lines };
  }

  it('logs the offer and the answer for an accepted dial', async () => {
    const { a, bLogs, incoming } = loggedPair();
    await a.dial(B, { relay: false, purpose: 'link', signal: new AbortController().signal });
    await vi.waitFor(() => expect(incoming).toHaveLength(1));
    const lines = bLogs.log.mock.calls.map(([line]) => line as string);
    expect(lines).toContainEqual(expect.stringMatching(/^rtc offer from 00000000 session [0-9a-f]{8} \(link, direct\)$/));
    expect(lines).toContainEqual(expect.stringMatching(/^rtc session [0-9a-f]{8} answered$/));
  }, 20_000);

  it('logs the failing step when ICE servers cannot be fetched', async () => {
    const { a, bLogs } = loggedPair(async () => {
      throw new Error('no directory');
    });
    const controller = new AbortController();
    const dialed = a.dial(B, { relay: false, purpose: 'link', signal: controller.signal }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(bLogs.log).toHaveBeenCalledWith(expect.stringMatching(/failed at ice-servers: no directory$/)));
    controller.abort();
    expect(await dialed).toBeInstanceOf(RtcDialAbortedError);
  }, 20_000);

  it('logs a dropped offer whose session belongs to another peer', async () => {
    const { h, a, bLogs, incoming } = loggedPair();
    await a.dial(B, { relay: false, purpose: 'link', signal: new AbortController().signal });
    await vi.waitFor(() => expect(incoming).toHaveLength(1));
    const offer = h.sent.find((frame) => frame.from === A && frame.data.sdp?.type === 'offer')!;
    h.deliver(B, C, offer.session, 'link', false, offer.data);
    await vi.waitFor(() =>
      expect(bLogs.log).toHaveBeenCalledWith(`rtc offer dropped: session ${offer.session.slice(0, 8)} belongs to 00000000, not cccccccc`),
    );
  }, 20_000);

  it('logs a candidate for an unknown session through debug only', async () => {
    const { h, bLogs } = loggedPair();
    h.deliver(B, A, 'f'.repeat(32), 'link', false, { candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
    await vi.waitFor(() => expect(bLogs.debug).toHaveBeenCalledWith('rtc candidate dropped: unknown session ffffffff from 00000000'));
    expect(bLogs.log).not.toHaveBeenCalled();
  });

  it('never logs SDP or candidate text', async () => {
    const { a, aLogs, bLogs, incoming, lines } = loggedPair();
    await a.dial(B, { relay: false, purpose: 'link', signal: new AbortController().signal });
    await vi.waitFor(() => expect(incoming).toHaveLength(1));
    const all = [...lines(aLogs), ...lines(bLogs)];
    expect(all.length).toBeGreaterThan(0);
    for (const line of all) {
      expect(line).not.toContain('v=0');
      expect(line).not.toContain('a=');
      expect(line).not.toContain('candidate:');
    }
  }, 20_000);
});

describe('RtcTransport candidate tallies (PAN-5242 WI-2)', () => {
  it('tallies candidates by kind and ignores duplicates', () => {
    const tally = new CandidateTally();
    const host = 'candidate:1 1 udp 1 127.0.0.1 9 typ host';
    tally.add(host);
    tally.add(host);
    tally.addSdp(['v=0', 'a=candidate:2 1 udp 1 203.0.113.9 9 typ relay', ''].join('\r\n'));
    tally.add('candidate:2 1 udp 1 203.0.113.9 9 typ relay');
    expect(tally.format()).toBe('2 (host 1, srflx 0, relay 1)');
  });

  it('reads the kind of a relay candidate werift serializes itself', () => {
    const candidate = new Candidate('f', 1, 'udp', 16777215, '203.0.113.9', 5000, 'relay', '198.51.100.2', 6000, undefined, 0, 'u');
    expect(candidateKind(candidate.toSdp())).toBe('relay');
    expect(candidateKind('candidate:' + candidate.toSdp())).toBe('relay');
  });

  it('logs gathered and received tallies on both sides of a direct dial', async () => {
    const h = hub();
    const aLogs = { log: vi.fn(), debug: vi.fn() };
    const bLogs = { log: vi.fn(), debug: vi.fn() };
    const incoming: Duplex[] = [];
    const a = new RtcTransport(h.port(A), () => undefined, aLogs);
    const b = new RtcTransport(h.port(B), (raw) => incoming.push(raw), bLogs);
    transports.push(a, b);
    await a.dial(B, { relay: false, purpose: 'link', signal: new AbortController().signal });
    await vi.waitFor(() => expect(incoming).toHaveLength(1));
    const aLines = aLogs.log.mock.calls.map(([line]) => line as string);
    const bLines = bLogs.log.mock.calls.map(([line]) => line as string);
    expect(aLines).toContainEqual(
      expect.stringMatching(/^rtc session [0-9a-f]{8} offer to 00000000 \(direct\): gathered [1-9]\d* \(host [1-9]\d*, srflx \d+, relay 0\)$/),
    );
    expect(bLines).toContainEqual(
      expect.stringMatching(
        /^rtc session [0-9a-f]{8} answer to 00000000 \(direct\): received [1-9]\d* \(host [1-9]\d*, srflx \d+, relay 0\), gathered [1-9]\d* /,
      ),
    );
    expect(bLines).toContainEqual(expect.stringMatching(/^rtc session [0-9a-f]{8} answered$/));
    expect([...aLines, ...bLines]).toContainEqual(expect.stringMatching(/ connected \(direct; gathered \d+ \(host /));
  }, 20_000);

  it('applies trickle candidates that arrive while the offer is still waiting on ICE servers', async () => {
    // A browser offer carries no a=candidate lines; the phone flushes its trickle burst on the
    // socket immediately behind the offer. The answerer used to drop that burst because it waits
    // on the directory for ICE servers before the session exists, so the answer logged received 0
    // and ICE never paired (direct and relay).
    const queued: Array<{ session: string; data: SignalData }> = [];
    let toInitiator: SignalHandler | null = null;
    let toAnswerer: SignalHandler | null = null;
    let releaseIce: () => void = () => undefined;
    const iceGate = new Promise<void>((resolve) => {
      releaseIce = resolve;
    });
    const initiator: RtcSignalingPort = {
      send(_to, session, _purpose, _relay, data) {
        queued.push({ session, data });
      },
      onSignal(handler) {
        toInitiator = handler;
        return () => {
          toInitiator = null;
        };
      },
      iceServers: async () => [],
    };
    const answererLogs = { log: vi.fn(), debug: vi.fn() };
    const answerer: RtcSignalingPort = {
      send(_to, session, purpose, relay, data) {
        setImmediate(() => toInitiator?.(B, session, purpose, relay, data));
      },
      onSignal(handler) {
        toAnswerer = handler;
        return () => {
          toAnswerer = null;
        };
      },
      iceServers: async () => {
        await iceGate;
        return [];
      },
    };
    const incoming: Duplex[] = [];
    const dialer = new RtcTransport(initiator, () => undefined);
    const responder = new RtcTransport(answerer, (raw) => incoming.push(raw), answererLogs);
    transports.push(dialer, responder);

    const opened = dialer.dial(B, { relay: false, purpose: 'link', signal: new AbortController().signal });
    // A failure before the await below must not surface as an unhandled rejection.
    void opened.catch(() => undefined);
    await vi.waitFor(() => expect(queued.some((frame) => frame.data.sdp?.type === 'offer')).toBe(true));
    const offer = queued.find((frame) => frame.data.sdp?.type === 'offer')!;
    const candidates = queued.filter((frame) => frame.data.candidate);
    expect(candidates.length).toBeGreaterThan(0);
    expect(offer.data.sdp!.sdp).toContain('a=candidate:');
    // werift's gathered offer also carries a=end-of-candidates. Leaving that line makes the answerer
    // ignore every candidate added afterwards, which a phone offer (gathering still open) does not.
    const stripped = offer.data.sdp!.sdp
      .split(/\r?\n/)
      .filter((line) => !line.startsWith('a=candidate:') && line !== 'a=end-of-candidates')
      .join(offer.data.sdp!.sdp.includes('\r\n') ? '\r\n' : '\n');
    expect(stripped).not.toContain('a=candidate:');
    expect(stripped).not.toContain('a=end-of-candidates');

    toAnswerer!(A, offer.session, 'link', false, { sdp: { type: 'offer', sdp: stripped } });
    const stranger = 'cccccccc-0000-4000-8000-00000000000c';
    toAnswerer!(stranger, offer.session, 'link', false, {
      candidate: { candidate: 'candidate:99 1 udp 1 198.51.100.9 9 typ host', sdpMid: '0', sdpMLineIndex: 0 },
    });
    for (const frame of candidates) toAnswerer!(A, offer.session, 'link', false, frame.data);

    const debugLines = answererLogs.debug.mock.calls.map(([line]) => line as string);
    expect(debugLines.some((line) => line.includes('unknown session'))).toBe(false);
    expect(debugLines).toContain('rtc candidate dropped: session ' + offer.session.slice(0, 8) + ' belongs to 00000000, not cccccccc');
    expect(debugLines.join('\n')).not.toContain('candidate:');

    releaseIce();
    await vi.waitFor(() =>
      expect(answererLogs.log).toHaveBeenCalledWith(
        expect.stringMatching(/^rtc session [0-9a-f]{8} answer to 00000000 \(direct\): received [1-9]\d* \(host [1-9]\d*, srflx \d+, relay 0\), gathered /),
      ),
    );
    await vi.waitFor(() => expect(incoming).toHaveLength(1));
    await opened;
    expect(responder.peerConnectionCount()).toBe(1);
  }, 20_000);

  it('holds at most MAX_EARLY_CANDIDATES trickle candidates for an offer still waiting on ICE servers', async () => {
    let toAnswerer: SignalHandler | null = null;
    let releaseIce: () => void = () => undefined;
    const iceGate = new Promise<void>((resolve) => {
      releaseIce = resolve;
    });
    const answererLogs = { log: vi.fn(), debug: vi.fn() };
    const answerer: RtcSignalingPort = {
      send() {},
      onSignal(handler) {
        toAnswerer = handler;
        return () => {
          toAnswerer = null;
        };
      },
      iceServers: async () => {
        await iceGate;
        return [];
      },
    };
    const responder = new RtcTransport(answerer, () => undefined, answererLogs);
    transports.push(responder);
    const session = 'dddddddd-0000-4000-8000-00000000000d';
    toAnswerer!(A, session, 'link', false, { sdp: { type: 'offer', sdp: 'v=0' } });
    for (let i = 0; i < MAX_EARLY_CANDIDATES + 2; i++) {
      toAnswerer!(A, session, 'link', false, {
        candidate: { candidate: `candidate:${i} 1 udp 1 198.51.100.${i % 250} 9 typ host`, sdpMid: '0', sdpMLineIndex: 0 },
      });
    }
    const capped = answererLogs.debug.mock.calls
      .map(([line]) => line as string)
      .filter((line) => line === `rtc candidate dropped: session dddddddd already holds ${MAX_EARLY_CANDIDATES} early candidates`);
    expect(capped).toHaveLength(2);
    // The held candidates reach the peer connection once ICE servers arrive: exactly the first 64.
    releaseIce();
    await vi.waitFor(() =>
      expect(answererLogs.log).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(`^rtc session dddddddd answer to 00000000 \\(direct\\): received ${MAX_EARLY_CANDIDATES} \\(host ${MAX_EARLY_CANDIDATES}, srflx 0, relay 0\\), gathered `),
        ),
      ),
    );
  });
});

describe('RtcTransport relay fail-fast (PAN-5242 WI-3)', () => {
  it('fails a relay dial at once when it gathers no relay candidate', async () => {
    const h = hub();
    const a = new RtcTransport(h.port(A, async () => [{ urls: ['turn:127.0.0.1:1?transport=tcp'], username: 'u', credential: 'p' }]), () => undefined);
    transports.push(a);
    const error = await a
      .dial(B, { relay: true, purpose: 'link', signal: new AbortController().signal })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChannelOpenError);
    expect((error as ChannelOpenError).code).toBe('unreachable');
    expect(isNoRelayCandidate(error)).toBe(true);
    expect((error as Error).message).toContain('turn:127.0.0.1:1?transport=tcp');
    expect(h.sent.some((frame) => frame.data.sdp)).toBe(false);
    expect(a.peerConnectionCount()).toBe(0);
  }, 5_000);

  it('does not fail fast when the relay list has no TURN URL', async () => {
    const h = hub();
    const a = new RtcTransport(h.port(A), () => undefined);
    transports.push(a);
    const noAnswer = 'cccccccc-0000-4000-8000-00000000000c';
    const controller = new AbortController();
    const dial = a.dial(noAnswer, { relay: true, purpose: 'link', signal: controller.signal }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(h.sent.some((frame) => frame.data.sdp?.type === 'offer')).toBe(true));
    controller.abort();
    const error = await dial;
    expect(error).toBeInstanceOf(RtcDialAbortedError);
    expect(isNoRelayCandidate(error)).toBe(false);
  }, 20_000);

  it('recognizes only the no-relay-candidate cause', () => {
    expect(isNoRelayCandidate(new Error('x'))).toBe(false);
    expect(isNoRelayCandidate(new ChannelOpenError('unreachable', 'x'))).toBe(false);
    expect(isNoRelayCandidate(new ChannelOpenError('unreachable', 'x', { cause: 'no-relay-candidate' }))).toBe(true);
  });
});

describe('RtcTransport ICE restart (PAN-5046 FR-6)', () => {
  /**
   * A werift peer connection that plays the phone dialer through the hub: one session, candidates held
   * until the offer is out and until the answer is applied, and `restart()` for a same-session ICE restart.
   */
  function phone(h: ReturnType<typeof hub>) {
    const port = h.port(A);
    const session = randomBytes(16).toString('hex');
    const pc = new RTCPeerConnection({ iceServers: [] });
    const channel = pc.createDataChannel('ovdl', { ordered: true });
    let localSent = false;
    let remoteSet = false;
    const pendingLocal: NonNullable<SignalData['candidate']>[] = [];
    const pendingRemote: NonNullable<SignalData['candidate']>[] = [];
    const send = (data: SignalData) => port.send(B, session, 'link', false, data);
    const addRemote = async (candidate: NonNullable<SignalData['candidate']>) => {
      if (!remoteSet) pendingRemote.push(candidate);
      else await pc.addIceCandidate({ candidate: candidate.candidate, sdpMid: candidate.sdpMid ?? undefined, sdpMLineIndex: candidate.sdpMLineIndex ?? undefined }).catch(() => {});
    };
    let answers = 0;
    port.onSignal((_from, s, _purpose, _relay, data) => {
      if (s !== session) return;
      void (async () => {
        if (data.sdp?.type === 'answer' && pc.signalingState === 'have-local-offer') {
          await pc.setRemoteDescription({ type: 'answer', sdp: data.sdp.sdp });
          remoteSet = true;
          answers += 1;
          // werift as the offerer resets its ICE agent on an ICE restart but skips the new checks while DTLS is
          // still connected; a browser does not. Start them here so this werift stand-in behaves like the phone.
          if (answers > 1) for (const transport of pc.iceTransports) void transport.start().catch(() => {});
          for (const candidate of pendingRemote.splice(0)) await addRemote(candidate);
        }
        if (data.candidate) await addRemote(data.candidate);
      })();
    });
    pc.onIceCandidate.subscribe((candidate) => {
      if (!candidate) return;
      const json = candidate.toJSON();
      const out = { candidate: json.candidate, sdpMid: json.sdpMid ?? null, sdpMLineIndex: json.sdpMLineIndex ?? null };
      if (localSent) send({ candidate: out });
      else pendingLocal.push(out);
    });
    const offer = async (iceRestart: boolean) => {
      localSent = false;
      remoteSet = false;
      const description = await pc.createOffer({ iceRestart });
      await pc.setLocalDescription(description);
      send({ sdp: { type: 'offer', sdp: pc.localDescription!.sdp } });
      localSent = true;
      for (const candidate of pendingLocal.splice(0)) send({ candidate });
    };
    return { pc, channel, session, offer, answers: () => answers };
  }

  it('answers an ice-restart offer on the same session and keeps the data channel open', async () => {
    const h = hub();
    const bLogs = { log: vi.fn(), debug: vi.fn() };
    const incoming: Duplex[] = [];
    const b = new RtcTransport(h.port(B), (raw) => incoming.push(raw), bLogs);
    transports.push(b);
    const p = phone(h);
    const opened = new Promise<void>((resolve) => p.channel.stateChanged.subscribe((state) => state === 'open' && resolve()));
    await p.offer(false);
    await opened;
    await vi.waitFor(() => expect(incoming).toHaveLength(1));
    const accepted = incoming[0]!;
    const toPhone = (bytes: Buffer) =>
      new Promise<Buffer>((resolve) => {
        const { unSubscribe } = p.channel.onMessage.subscribe((data) => {
          unSubscribe();
          resolve(Buffer.from(data as Buffer));
        });
        accepted.write(bytes);
      });
    expect((await toPhone(Buffer.from('0123456789'))).toString()).toBe('0123456789');

    const before = h.sent.length;
    await p.offer(true);
    await vi.waitFor(() => expect(p.answers()).toBe(2), { timeout: 10_000 });
    await vi.waitFor(() => expect(p.pc.connectionState).toBe('connected'), { timeout: 10_000 });

    const lines = bLogs.log.mock.calls.map(([line]) => line as string);
    const s8 = p.session.slice(0, 8);
    expect(lines).toContain(`rtc session ${s8} ice restart from 00000000`);
    expect(lines.filter((line) => line === `rtc session ${s8} answered`)).toHaveLength(2);
    // The replace line reads "a new offer (session X) replaced it" (PAN-6156); match its stable tail.
    expect(lines.some((line) => line.includes('replaced it'))).toBe(false);
    expect([...lines, ...bLogs.debug.mock.calls.map(([line]) => line as string)].some((line) => line.includes('v=0'))).toBe(false);
    expect(b.peerConnectionCount()).toBe(1);
    // The machine sends no candidate of the new generation before its answer.
    const fromMachine = h.sent.slice(before).filter((frame) => frame.from === B && frame.session === p.session);
    expect(fromMachine[0]?.data.sdp?.type).toBe('answer');
    expect(fromMachine.filter((frame) => frame.data.sdp?.type === 'answer')).toHaveLength(1);

    expect((await toPhone(Buffer.from('9876543210'))).toString()).toBe('9876543210');
    const back = readBytes(accepted, 10);
    p.channel.send(Buffer.from('abcdefghij'));
    expect((await back).toString()).toBe('abcdefghij');
    await p.pc.close();
  }, 15_000);

  it('a replacing offer logs the old and new session ids, the age and whether a channel opened (PAN-6156 FR-4)', async () => {
    const dateNow = vi.spyOn(Date, 'now');
    try {
      dateNow.mockReturnValue(1_000_000);
      const h = hub();
      const bLogs = { log: vi.fn(), debug: vi.fn() };
      const incoming: Duplex[] = [];
      const b = new RtcTransport(h.port(B), (raw) => incoming.push(raw), bLogs);
      transports.push(b);

      const p1 = phone(h);
      const opened = new Promise<void>((resolve) => p1.channel.stateChanged.subscribe((state) => state === 'open' && resolve()));
      await p1.offer(false);
      await opened;
      await vi.waitFor(() => expect(incoming).toHaveLength(1));

      dateNow.mockReturnValue(1_000_000 + 7_432);
      const p2 = phone(h);
      await p2.offer(false);
      await vi.waitFor(() => expect(bLogs.log.mock.calls.some(([line]) => (line as string).includes('replaced it'))).toBe(true));

      const lines = bLogs.log.mock.calls.map(([line]) => line as string);
      const replaceLine = lines.find((line) => line.includes('replaced it'))!;
      expect(replaceLine).toContain(p1.session.slice(0, 8));
      expect(replaceLine).toContain(p2.session.slice(0, 8));
      expect(replaceLine).toContain('age 7s');
      expect(replaceLine).toContain('channel opened: yes');

      await p1.pc.close();
      await p2.pc.close();
    } finally {
      dateNow.mockRestore();
    }
  }, 15_000);
});
