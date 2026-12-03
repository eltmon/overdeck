import net from 'node:net';
import tls from 'node:tls';
import { describe, expect, it } from 'vitest';
import { MAX_CLIENT_HELLO_RECORDS, parseClientHello } from '../../../../services/mcp-relay/src/client-hello.ts';

/** Connects a real TLS client to a plain TCP server and returns the first ClientHello it sends. */
async function captureClientHello(opts: { servername?: string; ALPNProtocols?: string[] }): Promise<Buffer> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      server.on('connection', (socket) => {
        let buf = Buffer.alloc(0);
        socket.on('data', (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk]);
          if (parseClientHello(buf).status === 'incomplete') return;
          socket.destroy();
          resolve(buf);
        });
        socket.on('error', () => {});
      });
      const client = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...opts });
      client.on('error', () => {});
      client.on('close', () => {
        setImmediate(() => reject(new Error('client closed before a ClientHello was captured')));
      });
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** The bytes of the first TLS record only. */
function firstRecord(buf: Buffer): Buffer {
  return buf.subarray(0, 5 + buf.readUInt16BE(3));
}

function record(payload: Buffer, contentType = 22): Buffer {
  const header = Buffer.from([contentType, 3, 1, 0, 0]);
  header.writeUInt16BE(payload.length, 3);
  return Buffer.concat([header, payload]);
}

function resplit(hello: Buffer, at: number): Buffer {
  const payload = hello.subarray(5);
  return Buffer.concat([record(payload.subarray(0, at)), record(payload.subarray(at))]);
}

/** The same handshake bytes spread over `count` TLS records of near-equal size. */
function resplitInto(hello: Buffer, count: number): Buffer {
  const payload = hello.subarray(5);
  const size = Math.ceil(payload.length / count);
  const records: Buffer[] = [];
  for (let start = 0; start < payload.length; start += size) records.push(record(payload.subarray(start, start + size)));
  return Buffer.concat(records);
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}

/** A minimal synthetic ClientHello record carrying the given raw extensions block. */
function syntheticHello(extensions: Buffer, handshakeType = 1): Buffer {
  const body = Buffer.concat([
    Buffer.from([3, 3]),
    Buffer.alloc(32, 7),
    Buffer.from([0]),
    u16(2),
    Buffer.from([0x13, 0x01]),
    Buffer.from([1, 0]),
    u16(extensions.length),
    extensions,
  ]);
  const handshakeHeader = Buffer.from([handshakeType, 0, 0, 0]);
  handshakeHeader.writeUIntBE(body.length, 1, 3);
  return record(Buffer.concat([handshakeHeader, body]));
}

function sniExtension(name: Buffer, declaredLength = name.length): Buffer {
  const entry = Buffer.concat([Buffer.from([0]), u16(declaredLength), name]);
  const list = Buffer.concat([u16(entry.length), entry]);
  return Buffer.concat([u16(0), u16(list.length), list]);
}

describe('parseClientHello (PAN-5491 W-4)', () => {
  it('reads SNI and ALPN from a real ClientHello', async () => {
    const hello = await captureClientHello({
      servername: 'abcdefghijk2.mcp.overdeck.ai',
      ALPNProtocols: ['acme-tls/1', 'http/1.1'],
    });
    expect(parseClientHello(hello)).toEqual({
      status: 'ok',
      serverName: 'abcdefghijk2.mcp.overdeck.ai',
      alpn: ['acme-tls/1', 'http/1.1'],
    });
  });

  it('lowercases an uppercase servername', async () => {
    const hello = await captureClientHello({ servername: 'ABCDEFGHIJK2.MCP.OVERDECK.AI' });
    expect(parseClientHello(hello)).toMatchObject({ status: 'ok', serverName: 'abcdefghijk2.mcp.overdeck.ai' });
  });

  it('answers a null serverName when the client sends no SNI', async () => {
    const hello = await captureClientHello({ ALPNProtocols: ['http/1.1'] });
    expect(parseClientHello(hello)).toEqual({ status: 'ok', serverName: null, alpn: ['http/1.1'] });
  });

  it('answers incomplete for every strict prefix and the same result for two records', async () => {
    const hello = firstRecord(
      await captureClientHello({ servername: 'abcdefghijk2.mcp.overdeck.ai', ALPNProtocols: ['h2', 'http/1.1'] }),
    );
    const whole = parseClientHello(hello);
    expect(whole.status).toBe('ok');
    for (let length = 0; length < hello.length; length++) {
      expect(parseClientHello(hello.subarray(0, length))).toEqual({ status: 'incomplete' });
    }
    expect(parseClientHello(resplit(hello, 2))).toEqual(whole);
    expect(parseClientHello(resplit(hello, Math.floor((hello.length - 5) / 2)))).toEqual(whole);
  });

  it('reassembles a hello spread over the most records allowed and refuses one more', async () => {
    const hello = firstRecord(
      await captureClientHello({ servername: 'abcdefghijk2.mcp.overdeck.ai', ALPNProtocols: ['acme-tls/1', 'http/1.1'] }),
    );
    const whole = parseClientHello(hello);
    expect(whole.status).toBe('ok');
    expect(parseClientHello(resplitInto(hello, MAX_CLIENT_HELLO_RECORDS))).toEqual(whole);
    // One byte per record for the first records reaches the limit before the hello is complete.
    const payload = hello.subarray(5);
    const tooMany = Buffer.concat([
      ...Array.from({ length: MAX_CLIENT_HELLO_RECORDS }, (_, i) => record(payload.subarray(i, i + 1))),
      record(payload.subarray(MAX_CLIENT_HELLO_RECORDS)),
    ]);
    expect(parseClientHello(tooMany)).toEqual({ status: 'invalid' });
  });

  it('refuses a 16 KiB hello sent as one-byte records instead of reassembling it', () => {
    const header = Buffer.from([1, 0, 0x40, 0x00]); // ClientHello, msgLength 16_384
    const body = Buffer.concat([header, Buffer.alloc(3_068, 0x41)]);
    const oneByteRecords = Buffer.concat(Array.from(body, (byte) => record(Buffer.from([byte]))));
    expect(oneByteRecords.length).toBe(18_432);
    expect(parseClientHello(oneByteRecords)).toEqual({ status: 'invalid' });
    for (let length = 0; length <= 5 * MAX_CLIENT_HELLO_RECORDS; length++) {
      expect(parseClientHello(oneByteRecords.subarray(0, length))).toEqual({ status: 'incomplete' });
    }
  });

  it('refuses an application-data record and a non-ClientHello handshake', async () => {
    const hello = firstRecord(await captureClientHello({ servername: 'abcdefghijk2.mcp.overdeck.ai' }));
    const appData = Buffer.from(hello);
    appData[0] = 23;
    expect(parseClientHello(appData)).toEqual({ status: 'invalid' });
    const serverHello = Buffer.from(hello);
    serverHello[5] = 2;
    expect(parseClientHello(serverHello)).toEqual({ status: 'invalid' });
    expect(parseClientHello(syntheticHello(Buffer.alloc(0), 2))).toEqual({ status: 'invalid' });
  });

  it('refuses a server-name length that overruns its extension', () => {
    const good = syntheticHello(sniExtension(Buffer.from('abcdefghijk2.mcp.overdeck.ai')));
    expect(parseClientHello(good)).toEqual({ status: 'ok', serverName: 'abcdefghijk2.mcp.overdeck.ai', alpn: [] });
    const overrun = syntheticHello(sniExtension(Buffer.from('abcdefghijk2.mcp.overdeck.ai'), 200));
    expect(parseClientHello(overrun)).toEqual({ status: 'invalid' });
  });

  it('refuses a server name with characters outside the hostname set', () => {
    expect(parseClientHello(syntheticHello(sniExtension(Buffer.from('bad name.example'))))).toEqual({
      status: 'invalid',
    });
  });
});
