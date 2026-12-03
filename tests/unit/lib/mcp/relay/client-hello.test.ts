/**
 * PAN-5492 W-10: readClientHello against real ClientHellos captured from Node's TLS
 * client over an in-memory duplex pair (no network, no timers).
 */
import { duplexPair } from 'node:stream';
import tls from 'node:tls';

import { describe, expect, it } from 'vitest';

import { MAX_CLIENT_HELLO_BYTES, readClientHello } from '../../../../../src/lib/mcp/relay/client-hello.js';

const HOST = 'abcdefghijk2.mcp.overdeck.ai';

/** The first bytes a TLS client writes: its ClientHello record(s). */
function captureClientHello(options: Pick<tls.ConnectionOptions, 'servername' | 'ALPNProtocols' | 'maxVersion'>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const [clientSide, serverSide] = duplexPair();
    const client = tls.connect({ socket: clientSide, rejectUnauthorized: false, ...options });
    client.on('error', () => undefined);
    serverSide.once('data', (chunk: Buffer) => {
      resolve(Buffer.from(chunk));
      client.destroy();
      serverSide.destroy();
    });
    serverSide.on('error', reject);
  });
}

/** Re-frame a single-record ClientHello as two handshake records split at `at` body bytes. */
function splitIntoTwoRecords(hello: Buffer, at: number): Buffer {
  const length = hello.readUInt16BE(3);
  const body = hello.subarray(5, 5 + length);
  const record = (part: Buffer) => {
    const header = Buffer.from([hello[0]!, hello[1]!, hello[2]!, 0, 0]);
    header.writeUInt16BE(part.length, 3);
    return Buffer.concat([header, part]);
  };
  return Buffer.concat([record(body.subarray(0, at)), record(body.subarray(at))]);
}

describe('readClientHello', () => {
  it.each([undefined, 'TLSv1.2' as const])('reads SNI and ALPN (maxVersion %s)', async (maxVersion) => {
    const hello = await captureClientHello({ servername: HOST, ALPNProtocols: ['acme-tls/1'], maxVersion });
    expect(readClientHello(hello)).toEqual({ status: 'ok', serverName: HOST, alpn: ['acme-tls/1'] });

    const offered = await captureClientHello({ servername: 'ABCDEFGHIJK2.mcp.overdeck.ai', ALPNProtocols: ['h2', 'http/1.1'], maxVersion });
    expect(readClientHello(offered)).toEqual({ status: 'ok', serverName: HOST, alpn: ['h2', 'http/1.1'] });
  });

  it('returns a null server name when the client sends none', async () => {
    const hello = await captureClientHello({ ALPNProtocols: ['http/1.1'] });
    expect(readClientHello(hello)).toEqual({ status: 'ok', serverName: null, alpn: ['http/1.1'] });
  });

  it('returns no ALPN when the client offers none', async () => {
    const hello = await captureClientHello({ servername: HOST });
    expect(readClientHello(hello)).toEqual({ status: 'ok', serverName: HOST, alpn: [] });
  });

  it('is incomplete for a prefix and for an empty buffer', async () => {
    const hello = await captureClientHello({ servername: HOST, ALPNProtocols: ['http/1.1'] });
    expect(readClientHello(hello.subarray(0, 10))).toEqual({ status: 'incomplete' });
    expect(readClientHello(hello.subarray(0, hello.length - 1))).toEqual({ status: 'incomplete' });
    expect(readClientHello(Buffer.alloc(0))).toEqual({ status: 'incomplete' });
  });

  it('is invalid for a non-handshake record, a plain HTTP request and a non-ClientHello', () => {
    expect(readClientHello(Buffer.from([23, 3, 3, 0, 5, 1, 2, 3, 4, 5]))).toEqual({ status: 'invalid' });
    expect(readClientHello(Buffer.from([23]))).toEqual({ status: 'invalid' });
    expect(readClientHello(Buffer.from('GET / HTTP/1.1\r\n\r\n'))).toEqual({ status: 'invalid' });
    expect(readClientHello(Buffer.from([22, 3, 1, 0, 4, 2, 0, 0, 0]))).toEqual({ status: 'invalid' });
  });

  it('is invalid for more than 16 KiB', async () => {
    const hello = await captureClientHello({ servername: HOST, ALPNProtocols: ['http/1.1'] });
    // A handshake header that claims a 17 KiB ClientHello.
    const huge = Buffer.from(hello.subarray(0, 9));
    huge.writeUIntBE(17 * 1024, 6, 3);
    expect(readClientHello(huge)).toEqual({ status: 'invalid' });
    // Many records that never complete the message.
    const record = Buffer.concat([Buffer.from([22, 3, 1, 0x01, 0x00]), Buffer.alloc(256)]);
    const start = Buffer.from(hello.subarray(0, 9));
    start.writeUInt16BE(4, 3);
    start.writeUIntBE(16_000, 6, 3);
    const many = Buffer.concat([start, ...Array.from({ length: 68 }, () => record)]);
    expect(many.length).toBeGreaterThan(MAX_CLIENT_HELLO_BYTES);
    expect(readClientHello(many)).toEqual({ status: 'invalid' });
  });

  it('parses the same hello split across two handshake records', async () => {
    const hello = await captureClientHello({ servername: HOST, ALPNProtocols: ['h2', 'http/1.1'], maxVersion: 'TLSv1.2' });
    const split = splitIntoTwoRecords(hello, 20);
    expect(readClientHello(split)).toEqual(readClientHello(hello));
    expect(readClientHello(split.subarray(0, 30))).toEqual({ status: 'incomplete' });
  });

  it('is invalid when a complete hello is truncated inside an extension', async () => {
    const hello = await captureClientHello({ servername: HOST, ALPNProtocols: ['http/1.1'] });
    // Shrink both lengths by 3 so the message ends inside its last extension.
    const cut = Buffer.from(hello.subarray(0, hello.length - 3));
    cut.writeUInt16BE(hello.readUInt16BE(3) - 3, 3);
    cut.writeUIntBE(hello.readUIntBE(6, 3) - 3, 6, 3);
    expect(readClientHello(cut)).toEqual({ status: 'invalid' });
  });
});
