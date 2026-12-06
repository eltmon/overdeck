import { describe, expect, it } from 'vitest';
import { parseProxyV2 } from '../../../../services/mcp-relay/src/proxy-v2.ts';

const SIGNATURE = [0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a];

function header(versionCommand: number, family: number, body: number[]): Buffer {
  const len = Buffer.alloc(2);
  len.writeUInt16BE(body.length);
  return Buffer.from([...SIGNATURE, versionCommand, family, ...len, ...body]);
}

function u16(n: number): number[] {
  return [n >> 8, n & 0xff];
}

describe('parseProxyV2 (PAN-5491 W-3)', () => {
  it('parses a TCP over IPv4 PROXY header', () => {
    const body = [203, 0, 113, 7, 10, 0, 0, 1, ...u16(40_000), ...u16(443)];
    const buf = Buffer.concat([header(0x21, 0x11, body), Buffer.from([0x16, 0x03, 0x01])]);
    expect(parseProxyV2(buf)).toEqual({
      status: 'ok',
      consumed: 28,
      command: 'proxy',
      clientIp: '203.0.113.7',
      clientPort: 40_000,
    });
  });

  it('parses a TCP over IPv6 PROXY header and skips its TLVs', () => {
    const source = [0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x07];
    const destination = new Array<number>(16).fill(0);
    const tlv = [0x04, ...u16(4), 1, 2, 3, 4];
    const body = [...source, ...destination, ...u16(443), ...u16(8443), ...tlv];
    expect(tlv).toHaveLength(7);
    expect(parseProxyV2(header(0x21, 0x21, body))).toEqual({
      status: 'ok',
      consumed: 16 + 36 + 7,
      command: 'proxy',
      clientIp: '2001:db8::7',
      clientPort: 443,
    });
  });

  it('answers local for a LOCAL command whatever the family byte says', () => {
    expect(parseProxyV2(header(0x20, 0x00, []))).toEqual({ status: 'ok', consumed: 16, command: 'local' });
    expect(parseProxyV2(header(0x20, 0x31, [1, 2, 3]))).toEqual({ status: 'ok', consumed: 19, command: 'local' });
  });

  it('answers incomplete for a signature prefix and for a header without its body', () => {
    expect(parseProxyV2(Buffer.from(SIGNATURE.slice(0, 8)))).toEqual({ status: 'incomplete' });
    expect(parseProxyV2(Buffer.alloc(0))).toEqual({ status: 'incomplete' });
    const full = header(0x21, 0x11, [203, 0, 113, 7, 10, 0, 0, 1, ...u16(40_000), ...u16(443)]);
    expect(parseProxyV2(full.subarray(0, 20))).toEqual({ status: 'incomplete' });
  });

  it('refuses a TLS record at once', () => {
    expect(parseProxyV2(Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00]))).toEqual({ status: 'invalid' });
    expect(parseProxyV2(Buffer.from([0x16]))).toEqual({ status: 'invalid' });
  });

  it('refuses version 1, an oversized length, an unknown command and a UNIX family', () => {
    expect(parseProxyV2(header(0x11, 0x11, new Array<number>(12).fill(0)))).toEqual({ status: 'invalid' });
    const big = header(0x21, 0x11, []);
    big.writeUInt16BE(4_000, 14);
    expect(parseProxyV2(big)).toEqual({ status: 'invalid' });
    expect(parseProxyV2(header(0x22, 0x11, new Array<number>(12).fill(0)))).toEqual({ status: 'invalid' });
    expect(parseProxyV2(header(0x21, 0x31, new Array<number>(216).fill(0)))).toEqual({ status: 'invalid' });
  });

  it('refuses address blocks shorter than their family needs', () => {
    expect(parseProxyV2(header(0x21, 0x11, new Array<number>(8).fill(0)))).toEqual({ status: 'invalid' });
    expect(parseProxyV2(header(0x21, 0x21, new Array<number>(20).fill(0)))).toEqual({ status: 'invalid' });
  });
});
