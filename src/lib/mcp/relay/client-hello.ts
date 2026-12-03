/**
 * PAN-5492 W-10 (D-7): read the server name (SNI) and the offered application protocols
 * (ALPN) from a TLS ClientHello, before any TLS object exists.
 *
 * The machine picks its certificate from this answer rather than from Node's TLS
 * callbacks, because their order depends on the TLS version: under TLS 1.2 the
 * `SNICallback` runs before the ALPN list is known. An ACME TLS-ALPN-01 validator offers
 * `acme-tls/1` and must get the challenge certificate, so the ALPN list is needed first.
 *
 * Layout read here (RFC 8446 §5.1 and §4.1.2, RFC 6066 §3, RFC 7301 §3.1):
 *   record:    type u8 (22 = handshake), version u16 (major 3), length u16, body
 *   handshake: type u8 (1 = ClientHello), length u24, then the ClientHello:
 *              version u16, random[32], session id <u8>, cipher suites <u16>,
 *              compression methods <u8>, extensions <u16>
 *   extension: type u16, length u16, data
 *     0  server_name: list <u16> of { name type u8 (0 = host_name), name <u16> }
 *     16 ALPN:        list <u16> of protocol names <u8>
 *
 * The handshake message may span several records; their bodies are concatenated. Every
 * read is bounds-checked. Bounded (NFR-8): at most 16 KiB and 64 records. Written fresh
 * for the dashboard (MIT); it shares no code with the relay service.
 */

export const MAX_CLIENT_HELLO_BYTES = 16_384;
export const MAX_CLIENT_HELLO_RECORDS = 64;

export type ClientHelloResult =
  | { status: 'incomplete' }
  | { status: 'invalid' }
  | { status: 'ok'; serverName: string | null; alpn: string[] };

const RECORD_HEADER_BYTES = 5;
const HANDSHAKE_HEADER_BYTES = 4;
const CONTENT_TYPE_HANDSHAKE = 22;
const HANDSHAKE_CLIENT_HELLO = 1;
const MAX_RECORD_BODY_BYTES = 16_384;
const EXT_SERVER_NAME = 0;
const EXT_ALPN = 16;
const HOST_NAME_RE = /^[A-Za-z0-9.-]{1,253}$/;

const INCOMPLETE: ClientHelloResult = { status: 'incomplete' };
const INVALID: ClientHelloResult = { status: 'invalid' };

export function readClientHello(buf: Buffer): ClientHelloResult {
  const bodies: Buffer[] = [];
  let bodyBytes = 0;
  let offset = 0;
  let records = 0;

  while (offset < buf.length) {
    // Judge each header byte as soon as it arrives, so a non-TLS stream fails fast.
    if (buf[offset] !== CONTENT_TYPE_HANDSHAKE) return INVALID;
    if (offset + 1 < buf.length && buf[offset + 1] !== 3) return INVALID;
    if (buf.length - offset < RECORD_HEADER_BYTES) break;
    const length = buf.readUInt16BE(offset + 3);
    if (length === 0 || length > MAX_RECORD_BODY_BYTES) return INVALID;
    records += 1;
    if (records > MAX_CLIENT_HELLO_RECORDS) return INVALID;

    const start = offset + RECORD_HEADER_BYTES;
    const available = Math.min(length, buf.length - start);
    bodies.push(buf.subarray(start, start + available));
    bodyBytes += available;

    const header = handshakeHeader(bodies, bodyBytes);
    if (header === 'invalid') return INVALID;
    if (header !== null && bodyBytes >= HANDSHAKE_HEADER_BYTES + header.length) {
      const message = Buffer.concat(bodies, bodyBytes).subarray(HANDSHAKE_HEADER_BYTES, HANDSHAKE_HEADER_BYTES + header.length);
      return parseClientHello(message);
    }
    if (available < length) break;
    offset = start + length;
  }

  return buf.length > MAX_CLIENT_HELLO_BYTES ? INVALID : INCOMPLETE;
}

/** The handshake header once its 4 bytes have arrived; null before; invalid for a non-ClientHello or an oversized one. */
function handshakeHeader(bodies: Buffer[], bodyBytes: number): { length: number } | null | 'invalid' {
  if (bodyBytes === 0) return null;
  const head = Buffer.concat(bodies, Math.min(bodyBytes, HANDSHAKE_HEADER_BYTES));
  if (head[0] !== HANDSHAKE_CLIENT_HELLO) return 'invalid';
  if (head.length < HANDSHAKE_HEADER_BYTES) return null;
  const length = head.readUIntBE(1, 3);
  if (length > MAX_CLIENT_HELLO_BYTES - HANDSHAKE_HEADER_BYTES) return 'invalid';
  return { length };
}

/** A bounds-checked reader over one complete ClientHello body; every overrun throws. */
class Reader {
  private pos = 0;

  constructor(private readonly buf: Buffer, private readonly end = buf.length) {}

  get remaining(): number {
    return this.end - this.pos;
  }

  u8(): number {
    this.need(1);
    return this.buf[this.pos++]!;
  }

  u16(): number {
    this.need(2);
    const value = this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return value;
  }

  bytes(length: number): Buffer {
    this.need(length);
    const slice = this.buf.subarray(this.pos, this.pos + length);
    this.pos += length;
    return slice;
  }

  /** A reader over the next `length` bytes, which this reader then skips. */
  sub(length: number): Reader {
    return new Reader(this.bytes(length));
  }

  private need(length: number): void {
    if (this.pos + length > this.end) throw new RangeError('ClientHello overrun');
  }
}

function parseClientHello(message: Buffer): ClientHelloResult {
  try {
    const hello = new Reader(message);
    hello.bytes(2 + 32); // legacy version, random
    hello.bytes(hello.u8()); // session id
    const cipherBytes = hello.u16();
    if (cipherBytes === 0 || cipherBytes % 2 !== 0) return INVALID;
    hello.bytes(cipherBytes);
    hello.bytes(hello.u8()); // compression methods
    if (hello.remaining === 0) return { status: 'ok', serverName: null, alpn: [] };

    const extensions = hello.sub(hello.u16());
    if (hello.remaining !== 0) return INVALID;
    let serverName: string | null = null;
    let alpn: string[] = [];
    const seen = new Set<number>();
    while (extensions.remaining > 0) {
      const type = extensions.u16();
      const data = extensions.sub(extensions.u16());
      // A repeated extension is malformed (RFC 8446 §4.2); refuse rather than pick one.
      if (seen.has(type)) return INVALID;
      seen.add(type);
      if (type === EXT_SERVER_NAME) {
        const name = readServerName(data);
        if (name === 'invalid') return INVALID;
        serverName = name;
      } else if (type === EXT_ALPN) {
        alpn = readAlpn(data);
      }
    }
    return { status: 'ok', serverName, alpn };
  } catch {
    return INVALID;
  }
}

/** The first host_name entry, lowercased; null when the list has none. */
function readServerName(data: Reader): string | null | 'invalid' {
  const list = data.sub(data.u16());
  while (list.remaining > 0) {
    const nameType = list.u8();
    const name = list.bytes(list.u16()).toString('latin1');
    if (nameType !== 0) continue;
    return HOST_NAME_RE.test(name) ? name.toLowerCase() : 'invalid';
  }
  return null;
}

function readAlpn(data: Reader): string[] {
  const list = data.sub(data.u16());
  const protocols: string[] = [];
  while (list.remaining > 0) {
    const length = list.u8();
    if (length === 0) throw new RangeError('empty ALPN protocol name');
    protocols.push(list.bytes(length).toString('latin1'));
  }
  return protocols;
}
