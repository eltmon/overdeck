/**
 * PAN-7160: upload progress through the phone's real layers: a request on the
 * encrypting stream, over `RtcDuplexWeb`, on a data channel that drains slowly.
 * If any layer hid the channel's backpressure, progress would reach 100% at
 * once and the 15-second limit of an attachment upload would cut off slow links.
 */
import { randomBytes } from 'node:crypto';

import SecretStream from '@hyperswarm/secret-stream';
import { expect, it } from 'vitest';

import { requestOnChannel } from '../http-client.js';
import { RTC_HIGH_WATER_BYTES, RTC_LOW_WATER_BYTES, RtcDuplexWeb } from '../rtc-duplex-web.js';

/** A data channel that keeps every sent byte buffered until the test drains it. */
class SlowDataChannel extends EventTarget {
  readyState: RTCDataChannelState = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  binaryType: BinaryType = 'blob';

  send(data: Uint8Array): void {
    this.bufferedAmount += data.byteLength;
  }

  drain(): void {
    this.bufferedAmount = 0;
    this.dispatchEvent(new Event('bufferedamountlow'));
  }

  close(): void {
    this.readyState = 'closed';
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

it('reports only what the data channel has taken, step by step', async () => {
  const channel = new SlowDataChannel();
  const raw = new RtcDuplexWeb(channel as unknown as RTCDataChannel, '0123-4567-89ab-cdef-0123');
  const stream = new SecretStream(true, raw, {
    handshake: {
      tx: randomBytes(32), rx: randomBytes(32), hash: randomBytes(64), publicKey: randomBytes(32), remotePublicKey: randomBytes(32),
    },
  });
  const abort = new AbortController();
  const progress: number[] = [];
  let total = 0;
  const request = requestOnChannel(
    stream,
    { method: 'POST', path: '/api/up', body: new Uint8Array(1024 * 1024) },
    { signal: abort.signal, onUploadProgress: (sent, all) => { progress.push(sent); total = all; } },
  );
  const settled = expect(request).rejects.toMatchObject({ name: 'AbortError' });

  await settle();
  expect(channel.bufferedAmountLowThreshold).toBe(RTC_LOW_WATER_BYTES);
  expect(progress.at(-1)).toBeGreaterThan(0);
  expect(progress.at(-1)).toBeLessThanOrEqual(RTC_HIGH_WATER_BYTES + 64 * 1024);

  // Each drain lets a little more through; nothing jumps to the end.
  let previous = progress.at(-1)!;
  let drains = 0;
  while (previous < total) {
    channel.drain();
    await settle();
    expect(progress.at(-1)).toBeGreaterThan(previous);
    previous = progress.at(-1)!;
    drains += 1;
  }
  expect(drains).toBeGreaterThanOrEqual(3);

  abort.abort();
  await settled;
});
