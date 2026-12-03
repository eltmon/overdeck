// PAN-5491 (PAN-5058 S-B, FR-1): SNI and ALPN extraction from a TLS ClientHello.
// The relay routes by SNI before any TLS terminates, so this reads the clear
// handshake bytes and nothing more. The caller accumulates bytes across TCP
// reads and calls again while the answer is `incomplete`.

export const MAX_CLIENT_HELLO_BYTES = 16_384;
/**
 * Most TLS records one ClientHello may span. Real clients use one or two; a
 * hello split into many tiny records would make each re-parse cost grow with
 * the record count, from an unauthenticated public port.
 */
export const MAX_CLIENT_HELLO_RECORDS = 64;

const RECORD_HEADER_BYTES = 5;
const MAX_RECORD_BYTES = 16_384;
const CONTENT_TYPE_HANDSHAKE = 22;
const HANDSHAKE_CLIENT_HELLO = 1;
const EXTENSION_SERVER_NAME = 0;
const EXTENSION_ALPN = 16;
const SERVER_NAME_RE = /^[A-Za-z0-9.-]{1,253}$/;

export type ClientHelloResult =
  | { readonly status: 'incomplete' }
  | { readonly status: 'invalid' }
  | { readonly status: 'ok'; readonly serverName: string | null; readonly alpn: readonly string[] };

const INCOMPLETE: ClientHelloResult = { status: 'incomplete' };
const INVALID: ClientHelloResult = { status: 'invalid' };

/** A bounds-checked cursor; every read past `end` throws `Overrun`. */
class Overrun extends Error {}

class Reader {
  private pos: number;
  private readonly buf: Buffer;
  private readonly end: number;

  constructor(buf: Buffer, start: number, end: number) {
    this.buf = buf;
    this.pos = start;
    this.end = end;
  }

  remaining(): number {
    return this.end - this.pos;
  }

  u8(): number {
    if (this.remaining() < 1) throw new Overrun();
    return this.buf[this.pos++]!;
  }

  u16(): number {
    if (this.remaining() < 2) throw new Overrun();
    const value = this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return value;
  }

  bytes(n: number): Buffer {
    if (this.remaining() < n) throw new Overrun();
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  /** A reader over the next `n` bytes; this reader skips past them. */
  sub(n: number): Reader {
    if (this.remaining() < n) throw new Overrun();
    const child = new Reader(this.buf, this.pos, this.pos + n);
    this.pos += n;
    return child;
  }
}

function parseServerName(ext: Reader): string | null | 'invalid' {
  const list = ext.sub(ext.u16());
  while (list.remaining() > 0) {
    const nameType = list.u8();
    const name = list.bytes(list.u16());
    if (nameType !== 0) continue;
    const text = name.toString('latin1');
    return SERVER_NAME_RE.test(text) ? text.toLowerCase() : 'invalid';
  }
  return null;
}

function parseAlpn(ext: Reader): string[] {
  const list = ext.sub(ext.u16());
  const protocols: string[] = [];
  while (list.remaining() > 0) protocols.push(list.bytes(list.u8()).toString('latin1'));
  return protocols;
}

function parseHelloBody(body: Reader): ClientHelloResult {
  body.bytes(2); // legacy_version
  body.bytes(32); // random
  const sessionIdLength = body.u8();
  if (sessionIdLength > 32) return INVALID;
  body.bytes(sessionIdLength);
  const cipherSuitesLength = body.u16();
  if (cipherSuitesLength < 2 || cipherSuitesLength % 2 !== 0) return INVALID;
  body.bytes(cipherSuitesLength);
  const compressionLength = body.u8();
  if (compressionLength < 1) return INVALID;
  body.bytes(compressionLength);

  let serverName: string | null = null;
  let alpn: readonly string[] = [];
  if (body.remaining() === 0) return { status: 'ok', serverName, alpn };

  const extensions = body.sub(body.u16());
  let sawServerName = false;
  let sawAlpn = false;
  while (extensions.remaining() > 0) {
    const type = extensions.u16();
    const ext = extensions.sub(extensions.u16());
    if (type === EXTENSION_SERVER_NAME && !sawServerName) {
      sawServerName = true;
      const name = parseServerName(ext);
      if (name === 'invalid') return INVALID;
      serverName = name;
    } else if (type === EXTENSION_ALPN && !sawAlpn) {
      sawAlpn = true;
      alpn = parseAlpn(ext);
    }
  }
  return { status: 'ok', serverName, alpn };
}

export function parseClientHello(buf: Buffer): ClientHelloResult {
  const fragments: Buffer[] = [];
  let handshakeBytes = 0;
  let msgLength = -1;
  let offset = 0;

  for (;;) {
    if (buf.length - offset < RECORD_HEADER_BYTES) {
      if (buf.length > offset && buf[offset] !== CONTENT_TYPE_HANDSHAKE) return INVALID;
      return INCOMPLETE;
    }
    const contentType = buf[offset]!;
    const versionMajor = buf[offset + 1]!;
    const recordLength = buf.readUInt16BE(offset + 3);
    if (contentType !== CONTENT_TYPE_HANDSHAKE || versionMajor !== 3) return INVALID;
    if (recordLength < 1 || recordLength > MAX_RECORD_BYTES) return INVALID;
    // The caller re-parses on every TCP read, so the record count must stay small (PAN-5491 review).
    if (fragments.length >= MAX_CLIENT_HELLO_RECORDS) return INVALID;
    const payloadStart = offset + RECORD_HEADER_BYTES;
    if (buf.length - payloadStart < recordLength) return INCOMPLETE;

    fragments.push(buf.subarray(payloadStart, payloadStart + recordLength));
    handshakeBytes += recordLength;
    offset = payloadStart + recordLength;

    if (msgLength < 0) {
      if (handshakeBytes < 4) continue;
      // The 4-byte handshake header may span records; copy only those 4 bytes.
      const header = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments, 4);
      if (header[0] !== HANDSHAKE_CLIENT_HELLO) return INVALID;
      msgLength = header.readUIntBE(1, 3);
      if (msgLength > MAX_CLIENT_HELLO_BYTES) return INVALID;
    }
    if (handshakeBytes < 4 + msgLength) continue;

    // Reassemble once, only when the whole message is here.
    const handshake = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments, handshakeBytes);
    try {
      return parseHelloBody(new Reader(handshake, 4, 4 + msgLength));
    } catch (error) {
      if (error instanceof Overrun) return INVALID;
      throw error;
    }
  }
}
