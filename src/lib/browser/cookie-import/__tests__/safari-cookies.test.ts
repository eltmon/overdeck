// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/BrowserImport/SafariCookies.test.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
//
// PAN-6045 adaptations: the jar is built at runtime with two pages; the flag, 2001-epoch,
// truncation and access-denied cases use injected file reads. Fixture values are assembled at runtime.
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { parseBinaryCookies, readSafariCookies, safariAccessDenied } from '../safari-cookies.js';

const value = (n: number) => ['fixture', 'value', String(n)].join('-');

interface Record {
  readonly domain: string;
  readonly name: string;
  readonly path: string;
  readonly value: string;
  readonly flags: number;
  /** Seconds since 2001-01-01. */
  readonly expiry: number;
}

function record(input: Record): Buffer {
  const strings = [input.domain, input.name, input.path, input.value].map((text) => Buffer.from(`${text}\0`));
  const header = Buffer.alloc(56);
  let offset = 56;
  const offsets = strings.map((text) => {
    const start = offset;
    offset += text.length;
    return start;
  });
  header.writeUInt32LE(offset, 0);
  header.writeUInt32LE(input.flags, 8);
  header.writeUInt32LE(offsets[0]!, 16);
  header.writeUInt32LE(offsets[1]!, 20);
  header.writeUInt32LE(offsets[2]!, 24);
  header.writeUInt32LE(offsets[3]!, 28);
  header.writeDoubleLE(input.expiry, 40);
  header.writeDoubleLE(0, 48);
  return Buffer.concat([header, ...strings]);
}

function page(records: ReadonlyArray<Buffer>): Buffer {
  const head = Buffer.alloc(12 + records.length * 4);
  head.writeUInt32BE(0x00000100, 0);
  head.writeUInt32LE(records.length, 4);
  let offset = head.length;
  records.forEach((body, index) => {
    head.writeUInt32LE(offset, 8 + index * 4);
    offset += body.length;
  });
  return Buffer.concat([head, ...records]);
}

function jar(pages: ReadonlyArray<Buffer>): Buffer {
  const head = Buffer.alloc(8 + pages.length * 4);
  head.write('cook', 0, 'latin1');
  head.writeUInt32BE(pages.length, 4);
  pages.forEach((body, index) => head.writeUInt32BE(body.length, 8 + index * 4));
  return Buffer.concat([head, ...pages, Buffer.alloc(8)]);
}

const base = { path: '/', expiry: 800_000_000 };

describe('parseBinaryCookies', () => {
  it('reads two pages and sets secure and httpOnly exactly where the flags do', () => {
    const buffer = jar([
      page([
        record({ ...base, domain: '.a.test', name: 'secure', value: value(1), flags: 0x1 }),
        record({ ...base, domain: 'b.test', name: 'httponly', value: value(2), flags: 0x4 }),
      ]),
      page([record({ ...base, domain: '.c.test', name: 'both', value: value(3), flags: 0x5, path: '/x' })]),
    ]);
    const result = parseBinaryCookies(buffer);
    expect(result.cookies.map((cookie) => [cookie.name, cookie.secure, cookie.httpOnly])).toEqual([
      ['secure', true, false],
      ['httponly', false, true],
      ['both', true, true],
    ]);
    expect(result.cookies[0]).toMatchObject({ url: 'https://a.test/', domain: '.a.test', value: value(1), sameSite: 'lax' });
    expect(result.cookies[1]).toMatchObject({ url: 'http://b.test/', domain: undefined });
    expect(result.cookies[2]).toMatchObject({ path: '/x', expirationDate: 800_000_000 + 978_307_200 });
  });

  it('converts a 2001-epoch expiry of 0 to 978307200', () => {
    const result = parseBinaryCookies(jar([page([record({ ...base, domain: 'a.test', name: 'old', value: value(4), flags: 0, expiry: 0 })])]));
    expect(result.cookies[0]?.expirationDate).toBe(978_307_200);
  });

  it('counts a record without a name as undecryptable', () => {
    const result = parseBinaryCookies(jar([page([record({ ...base, domain: '.a.test', name: '', value: value(5), flags: 0 })])]));
    expect(result.cookies).toEqual([]);
    expect(result).toMatchObject({ undecryptable: 1, undecryptableHosts: ['a.test'] });
  });

  it('fails with readFailed for a buffer truncated inside a record', () => {
    const buffer = jar([page([record({ ...base, domain: 'a.test', name: 'n', value: value(6), flags: 0 })])]);
    expect(() => parseBinaryCookies(buffer.subarray(0, buffer.length - 30))).toThrow(expect.objectContaining({ reason: 'readFailed' }));
    expect(() => parseBinaryCookies(Buffer.from('not a jar'))).toThrow(expect.objectContaining({ reason: 'readFailed' }));
  });
});

describe('readSafariCookies', () => {
  it('maps a denied read to needsFullDiskAccess and a malformed jar to readFailed', async () => {
    const denied = async () => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    };
    const fail = (readFile: () => Promise<Buffer>) => Effect.runPromise(Effect.flip(readSafariCookies('/jar', { readFile })));
    expect(await fail(denied)).toMatchObject({ reason: 'needsFullDiskAccess' });
    expect(await fail(async () => Buffer.from('cook'))).toMatchObject({ reason: 'readFailed' });
  });

  it('never puts a cookie value in an error message', async () => {
    const buffer = jar([page([record({ ...base, domain: 'a.test', name: 'n', value: value(7), flags: 0 })])]);
    const error = await Effect.runPromise(
      Effect.flip(readSafariCookies('/jar', { readFile: async () => buffer.subarray(0, buffer.length - 30) })),
    );
    expect(error.message).not.toContain(value(7));
  });
});

describe('safariAccessDenied', () => {
  it('is true when opening the jar fails with EPERM or EACCES, false otherwise', async () => {
    const failing = (code: string) => async () => {
      throw Object.assign(new Error(code), { code });
    };
    expect(await Effect.runPromise(safariAccessDenied('/jar', { openForRead: failing('EPERM') }))).toBe(true);
    expect(await Effect.runPromise(safariAccessDenied('/jar', { openForRead: failing('EACCES') }))).toBe(true);
    expect(await Effect.runPromise(safariAccessDenied('/jar', { openForRead: failing('ENOENT') }))).toBe(false);
    expect(await Effect.runPromise(safariAccessDenied('/jar', { openForRead: async () => undefined }))).toBe(false);
  });
});
