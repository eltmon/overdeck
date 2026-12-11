/**
 * PAN-6220 WI-8: `RtcDuplex` never lets a closed channel's queued bytes reach the wire after the
 * stream reset (FR-10), and werift still exposes the send queue it relies on (FR-11).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RTCPeerConnection, type RTCDataChannel } from 'werift';

import { dropQueuedMessages, RtcDuplex } from '../rtc-duplex.js';

/** The slice of werift's `Event` that `RtcDuplex` uses. */
class FakeEvent<T> {
  private readonly listeners = new Set<(value: T) => void>();
  subscribe(listener: (value: T) => void): { unSubscribe: () => void } {
    this.listeners.add(listener);
    return { unSubscribe: () => this.listeners.delete(listener) };
  }
  execute(value: T): void {
    for (const listener of [...this.listeners]) listener(value);
  }
  get size(): number {
    return this.listeners.size;
  }
}

type QueueEntry = [unknown, number, Uint8Array];

class FakeChannel {
  readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  readonly bufferedAmountLow = new FakeEvent<void>();
  readonly stateChanged = new FakeEvent<string>();
  readonly onMessage = new FakeEvent<Buffer | string>();
  closeCalls = 0;
  constructor(
    readonly id: number,
    readonly sctp: { dataChannelQueue: QueueEntry[] },
  ) {}
  send(): void {}
  close(): void {
    this.closeCalls += 1;
    this.readyState = 'closing';
  }
  /** The remote side reset the stream: werift reports `closed`. */
  remoteClose(): void {
    this.readyState = 'closed';
    this.stateChanged.execute('closed');
  }
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function setup(opts: { bufferedAmount?: number } = {}) {
  const queue: QueueEntry[] = [];
  const channel = new FakeChannel(3, { dataChannelQueue: queue });
  const other = new FakeChannel(5, { dataChannelQueue: queue });
  channel.bufferedAmount = opts.bufferedAmount ?? 0;
  const log = vi.fn();
  const stream = new RtcDuplex(channel as unknown as RTCDataChannel, '0123-4567-89ab-cdef', 'abcdef0123456789', { log });
  stream.on('error', () => {});
  return { queue, channel, other, stream, log };
}

describe('RtcDuplex send queue on close (PAN-6220 FR-10)', () => {
  it('destroy removes only this channel\'s queued entries and logs the count', () => {
    const { queue, channel, other, stream, log } = setup();
    const otherEntry: QueueEntry = [other, 53, new Uint8Array(4)];
    queue.push([channel, 53, new Uint8Array(1)], otherEntry, [channel, 53, new Uint8Array(2)]);
    const queueRef = channel.sctp.dataChannelQueue;

    stream.destroy();

    expect(queue).toEqual([otherEntry]);
    // Mutated in place: werift re-reads the same array.
    expect(channel.sctp.dataChannelQueue).toBe(queueRef);
    expect(channel.closeCalls).toBe(1);
    expect(log).toHaveBeenCalledWith('rtc session abcdef01 stream 3: dropped 2 queued messages of a closed channel (PAN-6220)');
  });

  it('a remote close removes this channel\'s queued entries', async () => {
    const { queue, channel, other, stream, log } = setup();
    const otherEntry: QueueEntry = [other, 53, new Uint8Array(4)];
    queue.push([channel, 53, new Uint8Array(1)], otherEntry);

    channel.remoteClose();
    await settle();

    expect(queue).toEqual([otherEntry]);
    expect(stream.destroyed).toBe(true);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain('dropped 1 queued messages of a closed channel (PAN-6220)');
  });

  it('end waits for bufferedAmount 0 before closing the channel', async () => {
    const { channel, stream } = setup({ bufferedAmount: 4096 });

    stream.end();
    await settle();
    expect(channel.closeCalls).toBe(0);
    expect(channel.bufferedAmountLowThreshold).toBe(0);

    channel.bufferedAmount = 0;
    channel.bufferedAmountLow.execute();
    await settle();
    expect(channel.closeCalls).toBe(1);
    expect(channel.bufferedAmountLow.size).toBe(0);
  });

  it('end closes when the channel reaches closed before it drains', async () => {
    const { channel, stream } = setup({ bufferedAmount: 4096 });
    let finished = false;
    stream.on('finish', () => {
      finished = true;
    });

    stream.end();
    await settle();
    expect(finished).toBe(false);

    channel.remoteClose();
    await settle();
    expect(stream.destroyed).toBe(true);
    expect(channel.bufferedAmountLow.size).toBe(0);
  });

  it('end closes at once when nothing is queued', async () => {
    const { channel, stream } = setup();

    stream.end();
    await settle();

    expect(channel.closeCalls).toBe(1);
  });

  it('no log line when nothing was queued', () => {
    const { stream, log } = setup();
    stream.destroy();
    expect(log).not.toHaveBeenCalled();
  });

  it('dropQueuedMessages returns 0 for a channel without a werift send queue', () => {
    expect(dropQueuedMessages({} as unknown as RTCDataChannel)).toBe(0);
  });
});

describe('werift send-queue guard (PAN-6220 FR-11)', () => {
  const connections: RTCPeerConnection[] = [];
  afterEach(async () => {
    await Promise.all(connections.splice(0).map((pc) => pc.close().catch(() => {})));
  });

  it('werift 0.25.1 exposes sctp.dataChannelQueue as an array on a data channel', async () => {
    const a = new RTCPeerConnection({ iceServers: [] });
    const b = new RTCPeerConnection({ iceServers: [] });
    connections.push(a, b);
    a.onIceCandidate.subscribe((candidate) => {
      if (candidate) void b.addIceCandidate(candidate.toJSON()).catch(() => {});
    });
    b.onIceCandidate.subscribe((candidate) => {
      if (candidate) void a.addIceCandidate(candidate.toJSON()).catch(() => {});
    });
    const channel = a.createDataChannel('guard', { ordered: true });
    const opened = new Promise<void>((resolve) => {
      channel.stateChanged.subscribe((state) => {
        if (state === 'open') resolve();
      });
    });
    await a.setLocalDescription(await a.createOffer());
    await b.setRemoteDescription(a.localDescription!);
    await b.setLocalDescription(await b.createAnswer());
    await a.setRemoteDescription(b.localDescription!);
    await opened;

    // If this fails after a werift upgrade, RtcDuplex's dropQueuedMessages silently does nothing.
    const queue = (channel as unknown as { sctp?: { dataChannelQueue?: unknown } }).sctp?.dataChannelQueue;
    expect(Array.isArray(queue)).toBe(true);
  }, 20_000);
});
