/**
 * A WebRTC data channel as a Node `Duplex` (PRD PAN-2356 WI-10, D-2356-11), so the secure channel
 * (`openChannelOverTransport`, `acceptChannel`) runs over a `direct` or `relay` route exactly as it
 * runs over TCP.
 *
 * Writes are split into messages of at most 16 KiB. While the channel's `bufferedAmount` is above
 * 1 MiB the write callback waits for `bufferedamountlow` (threshold 256 KiB), so a large response
 * applies backpressure instead of filling memory. There is no half-close on a data channel: ending
 * or destroying the stream closes the channel, and a closed channel ends and closes the stream.
 *
 * PAN-6220 D-6: ending drains (the channel closes once `bufferedAmount` is 0, so a response tail is
 * delivered before the stream reset); destroying or a remote close drops the channel's own entries
 * from werift's send queue first, so no closed channel's bytes reach the wire after the reset.
 */
import { Duplex } from 'node:stream';
import type { RTCDataChannel } from 'werift';

export const RTC_MAX_MESSAGE_BYTES = 16 * 1024;
export const RTC_HIGH_WATER_BYTES = 1024 * 1024;
export const RTC_LOW_WATER_BYTES = 256 * 1024;

/**
 * PAN-6220: werift 0.25.1 keeps a closing channel's entries in its transport's send queue and sends
 * them by stream id after the stream reset; a phone that reuses the id reads them as its next
 * channel's first bytes. These are werift internals, guarded by a test (FR-11).
 */
interface WeriftSendQueueView {
  sctp?: { dataChannelQueue?: Array<[unknown, number, Uint8Array]> };
}

/** Removes `channel`'s own entries from werift's send queue in place; returns how many it removed. */
export function dropQueuedMessages(channel: RTCDataChannel): number {
  const queue = (channel as unknown as WeriftSendQueueView).sctp?.dataChannelQueue;
  if (!Array.isArray(queue)) return 0;
  let dropped = 0;
  // Splice in place, never reassign: werift's dataChannelFlush re-reads the property each loop.
  for (let i = queue.length - 1; i >= 0; i -= 1) {
    if (queue[i]?.[0] === channel) {
      queue.splice(i, 1);
      dropped += 1;
    }
  }
  return dropped;
}

export interface RtcDuplexOptions {
  /** Always-on log line sink; defaults to `console.warn` with the `[anywhere]` prefix. */
  log?: (message: string) => void;
}

export class RtcDuplex extends Duplex {
  /** `rtc:<first 16 hex of the peer environment id>`, so nothing treats it as an IP address. */
  readonly remoteAddress: string;
  /** Bytes received and sent on the data channel (ciphertext once the secure channel runs; relay metering). */
  bytesIn = 0;
  bytesOut = 0;
  private channelClosed = false;

  /** PAN-6156 FR-5: the signalling session id that created this channel's peer connection, or null for probes outside `RtcTransport`. */
  readonly session: string | null;
  private readonly log: (message: string) => void;

  constructor(
    private readonly channel: RTCDataChannel,
    peerEnvironmentId: string,
    session?: string,
    options: RtcDuplexOptions = {},
  ) {
    super({ allowHalfOpen: false });
    this.session = session ?? null;
    this.log = options.log ?? ((message) => console.warn(`[anywhere] ${message}`));
    this.remoteAddress = `rtc:${peerEnvironmentId.replace(/-/g, '').slice(0, 16)}`;
    channel.bufferedAmountLowThreshold = RTC_LOW_WATER_BYTES;
    channel.onMessage.subscribe((data) => {
      if (this.channelClosed) return;
      const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
      this.bytesIn += bytes.byteLength;
      this.push(bytes);
    });
    channel.stateChanged.subscribe((state) => {
      if (state === 'closed') this.onChannelClosed();
    });
    if (channel.readyState === 'closed') queueMicrotask(() => this.onChannelClosed());
  }

  private onChannelClosed(): void {
    if (this.channelClosed) return;
    this.channelClosed = true;
    this.dropQueued();
    this.push(null);
    this.destroy();
  }

  override _read(): void {
    // Data arrives as channel messages; there is no way to pause the remote sender.
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.channelClosed || this.channel.readyState !== 'open') {
      callback(new Error('data channel is closed'));
      return;
    }
    try {
      for (let offset = 0; offset < chunk.byteLength; offset += RTC_MAX_MESSAGE_BYTES) {
        this.channel.send(chunk.subarray(offset, offset + RTC_MAX_MESSAGE_BYTES));
      }
      this.bytesOut += chunk.byteLength;
    } catch (error) {
      callback(error as Error);
      return;
    }
    if (this.channel.bufferedAmount <= RTC_HIGH_WATER_BYTES) {
      callback();
      return;
    }
    const { unSubscribe } = this.channel.bufferedAmountLow.subscribe(() => {
      unSubscribe();
      callback();
    });
  }

  override _final(callback: (error?: Error | null) => void): void {
    // D-6: a graceful end delivers everything it wrote before the stream reset.
    if (this.channel.bufferedAmount === 0 || this.channel.readyState === 'closed') {
      this.closeChannel();
      callback();
      return;
    }
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      low.unSubscribe();
      state.unSubscribe();
      this.closeChannel();
      callback();
    };
    this.channel.bufferedAmountLowThreshold = 0;
    const low = this.channel.bufferedAmountLow.subscribe(finish);
    // Never hang: a channel that reaches closed first ends the wait too.
    const state = this.channel.stateChanged.subscribe((next) => {
      if (next === 'closed') finish();
    });
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    // D-6: nobody will read a destroyed channel's queued bytes, so they never reach the wire.
    this.dropQueued();
    this.closeChannel();
    callback(error);
  }

  private dropQueued(): void {
    const dropped = dropQueuedMessages(this.channel);
    if (dropped > 0) {
      this.log(`rtc session ${this.session?.slice(0, 8) ?? 'none'} stream ${this.channel.id ?? 'unknown'}: dropped ${dropped} queued messages of a closed channel (PAN-6220)`);
    }
  }

  private closeChannel(): void {
    if (this.channel.readyState === 'closed' || this.channel.readyState === 'closing') return;
    try {
      this.channel.close();
    } catch {
      // Already closing.
    }
  }
}
