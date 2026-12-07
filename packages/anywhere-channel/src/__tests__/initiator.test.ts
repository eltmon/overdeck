/**
 * PAN-4833 WI-4: the shared initiator sequence against an in-test responder
 * built from the package's own Noise and wire functions over `duplexPair()`.
 */
import { createRequire } from 'node:module';
import { type Duplex, duplexPair } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { nodeCrypto } from '../crypto-node.js';
import {
  ChannelOpenError,
  IK_MESSAGE2_BYTES,
  type InitiatorDone,
  type InitiatorOptions,
  RESPONDER_CLOSED_CAUSE,
  runInitiatorHandshake,
  withDeadline,
} from '../initiator.js';
import {
  approvalCommitment,
  approvalNonce,
  approvalSas,
  ikInitiator,
  ikResponder,
  pairingSecrets,
  prologueFor,
  type StaticKeyPair,
  xxPskResponder,
  xxResponder,
} from '../noise.js';
import {
  encodeFrame,
  encodePreamble,
  encodeRefusal,
  FrameReader,
  PAIRING_ID_LENGTH,
  parsePreambleHead,
  PREAMBLE_LENGTH,
  REFUSAL_CODES,
  type Refusal,
} from '../wire.js';

const _require = createRequire(import.meta.url);
const dh = _require('noise-handshake/dh') as { generateKeyPair(): StaticKeyPair };

const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/** Run the initiator over one end of a pair; resolves with what `finish` received. */
function open(raw: Duplex, opts: InitiatorOptions, onFinish?: (done: InitiatorDone<Duplex>) => void): Promise<InitiatorDone<Duplex>> {
  return withDeadline<InitiatorDone<Duplex>, Duplex>('test', opts, (_signal, track) => {
    track(raw);
    return runInitiatorHandshake(raw, 'test', opts, nodeCrypto, track, (done) => {
      onFinish?.(done);
      return done;
    });
  });
}

/** Responder: read the preamble, then answer the first handshake message with a refusal. */
async function refuseAfterPreamble(responder: Duplex, refusal: Refusal): Promise<void> {
  const reader = new FrameReader(responder);
  await reader.readBytes(PREAMBLE_LENGTH);
  await reader.readFrame();
  reader.detach();
  responder.write(encodeRefusal(refusal));
}

const pairs: Duplex[] = [];
function pair(): [Duplex, Duplex] {
  const [a, b] = duplexPair();
  pairs.push(a, b);
  return [a, b];
}

afterEach(() => {
  vi.useRealTimers();
  for (const end of pairs.splice(0)) end.destroy();
});

describe('runInitiatorHandshake', () => {
  it('pairing: hands finish the leftover bytes after message 3 is written', async () => {
    const [initiator, responder] = pair();
    const localKey = dh.generateKeyPair();
    const responderKey = dh.generateKeyPair();
    const code = 'odp_' + 'ab'.repeat(32);
    const { psk, pairingId } = pairingSecrets(nodeCrypto, code);

    const sent: Buffer[] = [];
    responder.on('data', (chunk: Buffer) => sent.push(Buffer.from(chunk)));
    const extra = Uint8Array.of(9, 8, 7, 6, 5);
    let bytesWrittenAtFinish = -1;
    const initiatorWrite = initiator.write.bind(initiator) as (chunk: Uint8Array) => boolean;
    let bytesWritten = 0;
    initiator.write = ((chunk: Uint8Array) => {
      bytesWritten += chunk.byteLength;
      return initiatorWrite(chunk);
    }) as typeof initiator.write;

    const responderDone = (async () => {
      const reader = new FrameReader(responder);
      await reader.readBytes(PREAMBLE_LENGTH);
      expect(toHex(await reader.readBytes(PAIRING_ID_LENGTH))).toBe(pairingId);
      const handshake = xxPskResponder(responderKey, psk, prologueFor('pairing', pairingId));
      const message1 = await reader.readFrame();
      if (message1.kind !== 'message') throw new Error('expected message 1');
      handshake.recv(message1.payload);
      // Message 2 and five unrelated bytes in one chunk.
      responder.write(Buffer.concat([encodeFrame(handshake.send()), extra]));
      const message3 = await reader.readFrame();
      if (message3.kind !== 'message') throw new Error('expected message 3');
      handshake.recv(message3.payload);
      reader.detach();
      return handshake;
    })();

    const done = await open(initiator, { mode: 'pairing', localKey, pairingCode: code }, () => {
      bytesWrittenAtFinish = bytesWritten;
    });
    const handshake = await responderDone;

    expect(toHex(done.leftover)).toBe(toHex(extra));
    // Everything the initiator sends (preamble, message 1, message 3) was written before finish ran.
    expect(bytesWrittenAtFinish).toBe(bytesWritten);
    expect(bytesWrittenAtFinish).toBe(sent.reduce((n, c) => n + c.byteLength, 0));
    expect(handshake.complete).toBe(true);
    expect(done.channel).toEqual({ mode: 'pairing', remoteKeyHex: toHex(responderKey.publicKey), pairingId });
    expect(toHex(done.handshake.remotePublicKey)).toBe(toHex(responderKey.publicKey));
  });

  it('link: hands finish the pinned channel marker', async () => {
    const [initiator, responder] = pair();
    const localKey = dh.generateKeyPair();
    const responderKey = dh.generateKeyPair();
    const remoteKeyHex = toHex(responderKey.publicKey);

    void (async () => {
      const reader = new FrameReader(responder);
      await reader.readBytes(PREAMBLE_LENGTH);
      const handshake = ikResponder(responderKey, prologueFor('link', null));
      const message1 = await reader.readFrame();
      if (message1.kind !== 'message') throw new Error('expected message 1');
      handshake.recv(message1.payload);
      reader.detach();
      responder.write(encodeFrame(handshake.send()));
    })();

    const done = await open(initiator, { mode: 'link', localKey, remoteKeyHex });
    expect(done.channel).toEqual({ mode: 'link', remoteKeyHex, pairingId: null });
    expect(done.leftover.byteLength).toBe(0);
  });

  it('a link responder that closes before message 2 rejects with identity-refused and cause responder-closed', async () => {
    const [initiator, responder] = pair();
    const remoteKeyHex = toHex(dh.generateKeyPair().publicKey);
    void (async () => {
      const reader = new FrameReader(responder);
      await reader.readBytes(PREAMBLE_LENGTH);
      await reader.readFrame();
      reader.detach();
      // end() reaches the initiator as 'end'; destroy() on a duplexPair end does not.
      responder.end();
    })();

    const error = await open(initiator, { mode: 'link', localKey: dh.generateKeyPair(), remoteKeyHex }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChannelOpenError);
    expect((error as ChannelOpenError).code).toBe('identity-refused');
    expect((error as ChannelOpenError).detail.cause).toBe(RESPONDER_CLOSED_CAUSE);
    expect((error as ChannelOpenError).detail.messageBytes).toBeUndefined();
  });

  it('a message 2 that does not decrypt rejects with identity-refused and no cause', async () => {
    const [initiator, responder] = pair();
    const localKey = dh.generateKeyPair();
    const responderKey = dh.generateKeyPair();
    const remoteKeyHex = toHex(responderKey.publicKey);

    void (async () => {
      const reader = new FrameReader(responder);
      await reader.readBytes(PREAMBLE_LENGTH);
      const handshake = ikResponder(responderKey, prologueFor('link', null));
      const message1 = await reader.readFrame();
      if (message1.kind !== 'message') throw new Error('expected message 1');
      handshake.recv(message1.payload);
      reader.detach();
      // A genuine message 2, with its last byte flipped so the initiator's AEAD check fails
      // (readFrame still succeeds: this is not a close).
      const message2 = handshake.send();
      message2[message2.length - 1] = (message2[message2.length - 1]! ^ 0xff) & 0xff;
      responder.write(encodeFrame(message2));
    })();

    const error = await open(initiator, { mode: 'link', localKey, remoteKeyHex }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChannelOpenError);
    expect((error as ChannelOpenError).code).toBe('identity-refused');
    expect((error as ChannelOpenError).detail.cause).toBeUndefined();
    // PAN-6220 FR-6: the failure names what message 2 was.
    expect((error as ChannelOpenError).detail.messageBytes).toBe(IK_MESSAGE2_BYTES);
    expect((error as ChannelOpenError).detail.recvError).toBe('could not verify data');
    expect((error as ChannelOpenError).message).toContain(`message 2 was 48 bytes, expected ${IK_MESSAGE2_BYTES}`);
  });

  it('a short message 2 reports its length and Insufficient bytes (PAN-6220 FR-6)', async () => {
    const [initiator, responder] = pair();
    const remoteKeyHex = toHex(dh.generateKeyPair().publicKey);
    void (async () => {
      const reader = new FrameReader(responder);
      await reader.readBytes(PREAMBLE_LENGTH);
      await reader.readFrame();
      reader.detach();
      // A 20-byte frame where message 2 belongs, e.g. stale bytes of another channel.
      responder.write(encodeFrame(new Uint8Array(20).fill(7)));
    })();

    const error = await open(initiator, { mode: 'link', localKey: dh.generateKeyPair(), remoteKeyHex }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChannelOpenError);
    expect((error as ChannelOpenError).code).toBe('identity-refused');
    expect((error as ChannelOpenError).detail.cause).toBeUndefined();
    expect((error as ChannelOpenError).detail.messageBytes).toBe(20);
    expect((error as ChannelOpenError).detail.recvError).toBe('Insufficient bytes');
  });

  it("a real IK responder's message 2 is IK_MESSAGE2_BYTES long (PAN-6220 FR-6)", () => {
    const initiatorKey = dh.generateKeyPair();
    const responderKey = dh.generateKeyPair();
    const prologue = prologueFor('link', null);
    const initiatorHandshake = ikInitiator(initiatorKey, responderKey.publicKey, prologue);
    const responderHandshake = ikResponder(responderKey, prologue);
    responderHandshake.recv(initiatorHandshake.send());
    const message2 = responderHandshake.send();
    expect(message2.length).toBe(IK_MESSAGE2_BYTES);
    expect(() => initiatorHandshake.recv(message2)).not.toThrow();
  });

  it.each<[Refusal, string]>([
    [{ code: REFUSAL_CODES.unknownPeer }, 'unknown-peer'],
    [{ code: REFUSAL_CODES.unsupported, linkProtocol: 2, serverVersion: '9.9.9' }, 'unsupported'],
    [{ code: REFUSAL_CODES.busy }, 'busy'],
  ])('maps refusal %o to %s', async (refusal, code) => {
    const [initiator, responder] = pair();
    const remoteKeyHex = toHex(dh.generateKeyPair().publicKey);
    void refuseAfterPreamble(responder, refusal);

    const error = await open(initiator, { mode: 'link', localKey: dh.generateKeyPair(), remoteKeyHex }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChannelOpenError);
    expect((error as ChannelOpenError).code).toBe(code);
    if (code === 'unsupported') expect((error as ChannelOpenError).detail.linkProtocol).toBe(2);
  });

  it('rejects with timeout when the responder stays silent', async () => {
    vi.useFakeTimers();
    const [initiator] = pair();
    const remoteKeyHex = toHex(dh.generateKeyPair().publicKey);
    const result = open(initiator, { mode: 'link', localKey: dh.generateKeyPair(), remoteKeyHex, timeoutMs: 10_000 }).catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(10_000);
    const error = await result;
    expect((error as ChannelOpenError).code).toBe('timeout');
    expect(initiator.destroyed).toBe(true);
  });

  it('rejects with aborted when the caller aborts', async () => {
    vi.useFakeTimers();
    const [initiator] = pair();
    const controller = new AbortController();
    const remoteKeyHex = toHex(dh.generateKeyPair().publicKey);
    const result = open(initiator, { mode: 'link', localKey: dh.generateKeyPair(), remoteKeyHex, signal: controller.signal }).catch(
      (e: unknown) => e,
    );

    controller.abort();
    const error = await result;
    expect((error as ChannelOpenError).code).toBe('aborted');
    expect(initiator.destroyed).toBe(true);
  });
});

describe('connector-request mode (PAN-5686)', () => {
  const requestId = 'c0ffee'.repeat(5) + '01';

  it('round-trips a mode-04 preamble with its request id', () => {
    const bytes = encodePreamble({ linkProtocol: 1, mode: 'connector-request', pairingId: requestId });
    expect(bytes[PREAMBLE_LENGTH - 1]).toBe(0x04);
    expect(parsePreambleHead(bytes.subarray(0, PREAMBLE_LENGTH))).toEqual({ linkProtocol: 1, mode: 'connector-request' });
    expect(toHex(bytes.subarray(PREAMBLE_LENGTH, PREAMBLE_LENGTH + PAIRING_ID_LENGTH))).toBe(requestId);
  });

  it('maps refusal 03 to pairing-refused with the connector-request message', async () => {
    const [initiator, responder] = pair();
    void (async () => {
      const reader = new FrameReader(responder);
      await reader.readBytes(PREAMBLE_LENGTH + PAIRING_ID_LENGTH);
      reader.detach();
      responder.write(encodeRefusal({ code: REFUSAL_CODES.pairingRefused }));
    })();

    const error = await open(initiator, { mode: 'connector-request', localKey: dh.generateKeyPair(), requestId }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChannelOpenError);
    expect((error as ChannelOpenError).code).toBe('pairing-refused');
    expect((error as ChannelOpenError).message).toBe(
      'The machine refused the connector request (it has too many pending requests, or the request expired)',
    );
  });

  it('maps a close right after the preamble to unsupported (an older machine)', async () => {
    const [initiator, responder] = pair();
    void (async () => {
      const reader = new FrameReader(responder);
      await reader.readBytes(PREAMBLE_LENGTH);
      reader.detach();
      // end() reaches the initiator as 'end'; destroy() on a duplexPair end does not.
      responder.end();
    })();

    const error = await open(initiator, { mode: 'connector-request', localKey: dh.generateKeyPair(), requestId }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChannelOpenError);
    expect((error as ChannelOpenError).code).toBe('unsupported');
  });

  it('maps a close after message 2 to pairing-refused', async () => {
    const [initiator, responder] = pair();
    const responderKey = dh.generateKeyPair();
    void (async () => {
      const reader = new FrameReader(responder);
      await reader.readBytes(PREAMBLE_LENGTH + PAIRING_ID_LENGTH);
      const handshake = xxResponder(responderKey, prologueFor('connector-request', requestId));
      const message1 = await reader.readFrame();
      if (message1.kind !== 'message') throw new Error('expected message 1');
      handshake.recv(message1.payload);
      responder.write(encodeFrame(handshake.send()));
      await reader.readFrame();
      reader.detach();
      // end() reaches the initiator as 'end'; destroy() on a duplexPair end does not.
      responder.end();
    })();

    const error = await open(initiator, { mode: 'connector-request', localKey: dh.generateKeyPair(), requestId }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChannelOpenError);
    expect((error as ChannelOpenError).code).toBe('pairing-refused');
  });

  it('completes against a responder and hands finish the connector-request marker with the SAS', async () => {
    const [initiator, responder] = pair();
    const localKey = dh.generateKeyPair();
    const responderKey = dh.generateKeyPair();

    const responderSas = (async () => {
      const reader = new FrameReader(responder);
      const preamble = await reader.readBytes(PREAMBLE_LENGTH);
      expect(parsePreambleHead(preamble).mode).toBe('connector-request');
      expect(toHex(await reader.readBytes(PAIRING_ID_LENGTH))).toBe(requestId);
      const handshake = xxResponder(responderKey, prologueFor('connector-request', requestId));
      const message1 = await reader.readFrame();
      if (message1.kind !== 'message') throw new Error('expected message 1');
      handshake.recv(message1.payload);
      responder.write(encodeFrame(handshake.send()));
      const message3 = await reader.readFrame();
      if (message3.kind !== 'message') throw new Error('expected message 3');
      handshake.recv(message3.payload);
      const hash = handshake.result().hash;
      const commitment = await reader.readFrame();
      if (commitment.kind !== 'message') throw new Error('expected commitment');
      const nonce = approvalNonce(nodeCrypto);
      responder.write(encodeFrame(nonce));
      const initiatorNonce = await reader.readFrame();
      if (initiatorNonce.kind !== 'message') throw new Error('expected nonce');
      reader.detach();
      expect(toHex(approvalCommitment(nodeCrypto, hash, initiatorNonce.payload))).toBe(toHex(commitment.payload));
      return approvalSas(nodeCrypto, hash, initiatorNonce.payload, nonce);
    })();

    const done = await open(initiator, { mode: 'connector-request', localKey, requestId });
    const sas = await responderSas;
    expect(done.channel).toEqual({
      mode: 'connector-request',
      remoteKeyHex: toHex(responderKey.publicKey),
      pairingId: null,
      requestId,
      approvalSas: sas,
    });
  });
});
