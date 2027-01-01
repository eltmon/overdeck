/**
 * PAN-8196: one long connection to Feishu or Lark, which brings the events of an app. See docs/managed-bots/localchat.md.
 *
 * Both sides send frames of protocol buffers (`pbbp2.Frame` in the SDK of the service, `@larksuiteoapi/node-sdk`). There are two
 * messages with ten fields of three kinds, so they are read and written here, without a library and its generated code.
 *
 * An event is answered with 200 only after it was stored. Without that answer, or with 500, the service brings it again: after 15
 * seconds, and later up to three times more. Events are taken one after the other.
 */
import { MessengerError } from './messengers-door.js';

// ---- frames ----

export interface LarkFrame {
  /** Both are 64 bits wide. */
  readonly seqId: bigint;
  readonly logId: bigint;
  readonly service: number;
  /** 0: about the connection. 1: an event. */
  readonly method: number;
  readonly headers: readonly (readonly [string, string])[];
  readonly encoding?: string;
  readonly type?: string;
  readonly payload?: Uint8Array;
  readonly logIdNew?: string;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
/** More than that is no event. */
const PARTS_MAX = 1_000;

/** Reads the fields of one message. Throws when it is cut off. */
function* fieldsOf(bytes: Uint8Array): Generator<{ readonly field: number; readonly value: bigint | Uint8Array }> {
  let at = 0;
  const varint = (): bigint => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = bytes[at++];
      if (byte === undefined) break;
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return BigInt.asUintN(64, value);
    }
    throw new Error('the frame is cut off');
  };
  const slice = (length: number): Uint8Array => {
    if (length > bytes.length - at) throw new Error('the frame is cut off');
    at += length;
    return bytes.subarray(at - length, at);
  };
  while (at < bytes.length) {
    const tag = Number(varint());
    const field = tag >>> 3;
    switch (tag & 7) {
      case 0: yield { field, value: varint() }; break;
      case 1: yield { field, value: slice(8) }; break;
      case 2: yield { field, value: slice(Number(varint())) }; break;
      case 5: yield { field, value: slice(4) }; break;
      default: throw new Error('the frame has a field of an unknown kind');
    }
  }
}

const numberOf = (value: bigint | Uint8Array): bigint => (typeof value === 'bigint' ? value : 0n);
const textOf = (value: bigint | Uint8Array): string => (typeof value === 'bigint' ? '' : utf8.decode(value));

export function readLarkFrame(bytes: Uint8Array): LarkFrame {
  const frame: { -readonly [K in keyof LarkFrame]: LarkFrame[K] } = { seqId: 0n, logId: 0n, service: 0, method: 0, headers: [] };
  const headers: [string, string][] = [];
  for (const { field, value } of fieldsOf(bytes)) {
    switch (field) {
      case 1: frame.seqId = numberOf(value); break;
      case 2: frame.logId = numberOf(value); break;
      case 3: frame.service = Number(BigInt.asIntN(32, numberOf(value))); break;
      case 4: frame.method = Number(BigInt.asIntN(32, numberOf(value))); break;
      case 5: {
        const header: [string, string] = ['', ''];
        if (typeof value !== 'bigint') for (const part of fieldsOf(value)) if (part.field === 1 || part.field === 2) header[part.field - 1] = textOf(part.value);
        headers.push(header);
        break;
      }
      case 6: frame.encoding = textOf(value); break;
      case 7: frame.type = textOf(value); break;
      case 8: if (typeof value !== 'bigint') frame.payload = value; break;
      case 9: frame.logIdNew = textOf(value); break;
    }
  }
  return { ...frame, headers };
}

export function writeLarkFrame({ seqId, logId, service, method, headers, encoding, type, payload, logIdNew }: LarkFrame): Buffer {
  const varint = (value: bigint): Buffer => {
    const bytes: number[] = [];
    let rest = BigInt.asUintN(64, value);
    for (; rest >= 0x80n; rest >>= 7n) bytes.push(Number(rest & 0x7fn) | 0x80);
    return Buffer.from([...bytes, Number(rest)]);
  };
  const number = (field: number, value: bigint): Buffer => Buffer.concat([varint(BigInt(field << 3)), varint(value)]);
  const bytes = (field: number, value: string | Uint8Array | undefined): Buffer => {
    if (value === undefined) return Buffer.alloc(0);
    const content = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
    return Buffer.concat([varint(BigInt((field << 3) | 2)), varint(BigInt(content.length)), content]);
  };
  return Buffer.concat([
    number(1, seqId), number(2, logId), number(3, BigInt(service)), number(4, BigInt(method)),
    ...headers.map(([key, value]) => bytes(5, Buffer.concat([bytes(1, key), bytes(2, value)]))),
    bytes(6, encoding), bytes(7, type), bytes(8, payload), bytes(9, logIdNew),
  ]);
}

// ---- the connection ----

const OPEN_MS = 20_000;
/** How long the service has to answer a ping. */
const PONG_MS = 30_000;
/** Shorter than the lease of the receiver, which each ping renews. */
const PING_MOST_MS = 90_000;
/** The parts of an event come right after each other. */
const PARTS_KEPT_MS = 10_000;

/** The parts of a `WebSocket` of `ws` that are used here. */
export interface LarkSocket {
  send(bytes: Uint8Array): void;
  close(): void;
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: unknown) => void): unknown;
  on(event: 'close' | 'error', listener: () => void): unknown;
}

export interface LarkConnectionOptions {
  /** Names the service in an error. */
  readonly label: string;
  /** Has a ticket in it, so it is in no error. */
  readonly url: string;
  readonly pingMs: number;
  connect(url: string): LarkSocket;
  readonly signal: AbortSignal;
  onOpen(): void;
  /** Resolves when the event is done with. Rejects when it has to come again. */
  onEvent(payload: unknown): Promise<void>;
  /** With each ping. False ends the connection. */
  onBeat(): boolean;
}

/** Resolves when it was ended here. Rejects with a `MessengerError` when the connection is lost. */
export function larkConnection({ label, url, pingMs, connect, signal, onOpen, onEvent, onBeat }: LarkConnectionOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    const service = Number(new URL(url).searchParams.get('service_id')) || 0;
    const parts = new Map<string, { readonly pieces: (Uint8Array | undefined)[]; readonly atMs: number }>();
    let everyMs = Math.min(pingMs, PING_MOST_MS);
    let isOver = false;
    let chain: Promise<void> = Promise.resolve();
    let pings: ReturnType<typeof setTimeout> | undefined;
    let patience: ReturnType<typeof setTimeout> | undefined;

    const socket = connect(url);
    const wait = (ms: number): void => {
      clearTimeout(patience);
      patience = setTimeout(lost, ms);
      patience.unref?.();
    };

    function end(error: MessengerError | null): void {
      if (isOver) return;
      isOver = true;
      clearTimeout(patience);
      clearTimeout(pings);
      signal.removeEventListener('abort', stop);
      try {
        socket.close();
      } catch {
        // It was closed already.
      }
      // An event that is being stored now is finished first.
      void chain.finally(() => (error === null ? resolve() : reject(error)));
    }
    function stop(): void { end(null); }
    function lost(): void { end(new MessengerError('offline', `The connection to ${label} ended`)); }

    function say(frame: LarkFrame): void {
      if (isOver) return;
      try {
        socket.send(writeLarkFrame(frame));
      } catch {
        lost();
      }
    }

    function ping(): void {
      if (!onBeat()) return stop();
      say({ seqId: 0n, logId: 0n, service, method: 0, headers: [['type', 'ping']] });
      // Sending it can end the connection, and after that no timer may start.
      if (isOver) return;
      wait(PONG_MS);
      pings = setTimeout(ping, everyMs);
      pings.unref?.();
    }

    /** The whole event; null while parts are missing. Throws when the parts do not fit together. */
    function whole(id: string, sum: number, seq: number, piece: Uint8Array): unknown {
      const nowMs = Date.now();
      for (const [key, { atMs }] of parts) if (nowMs - atMs > PARTS_KEPT_MS) parts.delete(key);
      if (!Number.isInteger(sum) || sum < 1 || sum > PARTS_MAX || !Number.isInteger(seq) || seq < 0 || seq >= sum) throw new Error('the parts are counted wrongly');
      const { pieces, atMs } = parts.get(id) ?? { pieces: new Array<Uint8Array | undefined>(sum).fill(undefined), atMs: nowMs };
      if (pieces.length !== sum) throw new Error('the parts are counted differently');
      pieces[seq] = piece;
      parts.set(id, { pieces, atMs });
      if (pieces.includes(undefined)) return null;
      parts.delete(id);
      return JSON.parse(utf8.decode(Buffer.concat(pieces as Uint8Array[])));
    }

    function take(frame: LarkFrame): void {
      const headers = new Map(frame.headers);
      if (frame.method === 0) {
        if (headers.get('type') !== 'pong' || frame.payload === undefined || frame.payload.length === 0) return;
        const { PingInterval: seconds } = JSON.parse(utf8.decode(frame.payload)) as { PingInterval?: unknown };
        if (typeof seconds === 'number' && seconds > 0) everyMs = Math.min(seconds * 1_000, PING_MOST_MS);
        return;
      }
      // Cards have buttons, and Overdeck sends none.
      if (frame.method !== 1 || headers.get('type') !== 'event' || frame.payload === undefined) return;
      const payload = whole(headers.get('message_id') ?? '', Number(headers.get('sum')), Number(headers.get('seq')), frame.payload);
      if (payload === null) return;
      chain = chain.then(async () => {
        if (isOver) return;
        const beganMs = Date.now();
        const code = await onEvent(payload).then(() => 200, () => 500);
        say({ ...frame, headers: [...frame.headers, ['biz_rt', String(Date.now() - beganMs)]], payload: Buffer.from(JSON.stringify({ code })) });
      });
    }

    wait(OPEN_MS);
    socket.on('open', () => {
      if (isOver) return;
      onOpen();
      ping();
    });
    socket.on('message', (data) => {
      if (isOver) return;
      clearTimeout(patience);
      try {
        take(readLarkFrame(data as Uint8Array));
      } catch {
        // It is not answered, so the service brings it again.
      }
    });
    socket.on('error', lost);
    socket.on('close', lost);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}
