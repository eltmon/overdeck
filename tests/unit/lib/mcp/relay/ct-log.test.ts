/**
 * PAN-5496 W-1: crt.sh lookup and parsing. Inline fixtures shaped like live crt.sh rows;
 * an injected fetch, so nothing reaches the network; fake timers drive the timeout.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CT_FETCH_TIMEOUT_MS,
  CT_MAX_BODY_BYTES,
  crtShQueryUrl,
  lookupCtLog,
  normalizeSerial,
  parseCrtShJson,
  zoneWildcard,
  type CtFetch,
} from '../../../../../src/lib/mcp/relay/ct-log.js';

const HOST = 'abcdefghijk2.mcp.overdeck.ai';

function row(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    issuer_ca_id: 295810,
    issuer_name: "C=US, O=Let's Encrypt, CN=R11",
    common_name: HOST,
    name_value: HOST,
    id: 1001,
    entry_timestamp: '2026-12-01T10:00:00.123',
    not_before: '2026-12-01T00:00:00',
    not_after: '2027-03-01T00:00:00',
    serial_number: '4a3f00aa',
    result_count: 2,
    ...overrides,
  };
}

const PRECERT_AND_CERT = [row({ id: 1001 }), row({ id: 1002 })];
const LEADING_ZERO = row({ id: 2001, serial_number: '01eee6aabb521d5e14fc315fd9985690' });
const WILDCARD = row({ id: 3001, common_name: '*.mcp.overdeck.ai', name_value: '*.mcp.overdeck.ai', serial_number: 'bb01' });
const MULTI_NAME = row({ id: 4001, common_name: 'a.example', name_value: 'A.example\nb.example', serial_number: 'cc02' });

function respond(body: string, init: ResponseInit = {}): CtFetch {
  return vi.fn(async () => new Response(body, { status: 200, ...init }));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('normalizeSerial / zoneWildcard / crtShQueryUrl', () => {
  it('lowercases, strips colons and leading zeros', () => {
    expect(normalizeSerial('01EE:E6')).toBe('1eee6');
    expect(normalizeSerial('00')).toBe('0');
    expect(normalizeSerial(' 0a b ')).toBe('ab');
  });

  it('builds the zone wildcard', () => {
    expect(zoneWildcard(HOST)).toBe('*.mcp.overdeck.ai');
  });

  it('builds the JSON query URL', () => {
    const url = new URL(crtShQueryUrl('*.mcp.overdeck.ai'));
    expect(url.origin + url.pathname).toBe('https://crt.sh/');
    expect(url.searchParams.get('q')).toBe('*.mcp.overdeck.ai');
    expect(url.searchParams.get('output')).toBe('json');
  });
});

describe('parseCrtShJson', () => {
  it('dedupes a precertificate and its certificate to one entry', () => {
    const entries = parseCrtShJson(JSON.stringify(PRECERT_AND_CERT));
    expect(entries).toEqual([
      {
        serial: '4a3f00aa',
        issuer: "C=US, O=Let's Encrypt, CN=R11",
        names: [HOST],
        notBefore: '2026-12-01T00:00:00.000Z',
        notAfter: '2027-03-01T00:00:00.000Z',
        crtShId: 1001,
      },
    ]);
  });

  it('normalizes serials, reads zoneless dates as UTC, keeps zoned dates', () => {
    const entries = parseCrtShJson(
      JSON.stringify([LEADING_ZERO, row({ serial_number: 'dd', not_after: '2026-07-23T00:00:00', not_before: '2026-04-24T02:00:00+02:00' })]),
    );
    expect(entries?.map((e) => e.serial)).toEqual(['1eee6aabb521d5e14fc315fd9985690', 'dd']);
    expect(entries?.[1].notAfter).toBe('2026-07-23T00:00:00.000Z');
    expect(entries?.[1].notBefore).toBe('2026-04-24T00:00:00.000Z');
  });

  it('collects lowercased names from name_value lines and common_name', () => {
    const entries = parseCrtShJson(JSON.stringify([MULTI_NAME, WILDCARD]));
    expect(entries?.[0].names).toEqual(['a.example', 'b.example']);
    expect(entries?.[1].names).toEqual(['*.mcp.overdeck.ai']);
  });

  it('skips malformed rows and defaults optional fields', () => {
    const entries = parseCrtShJson(
      JSON.stringify([
        null,
        'text',
        row({ serial_number: 42 }),
        row({ name_value: undefined }),
        row({ not_after: 'not a date' }),
        row({ serial_number: 'ee', issuer_name: null, id: 'x', not_before: null, common_name: null }),
      ]),
    );
    expect(entries).toEqual([{ serial: 'ee', issuer: '', names: [HOST], notBefore: '', notAfter: '2027-03-01T00:00:00.000Z', crtShId: 0 }]);
  });

  it('returns null for a body that is not a JSON array', () => {
    expect(parseCrtShJson('<html>502 Bad Gateway</html>')).toBeNull();
    expect(parseCrtShJson('{"a":1}')).toBeNull();
    expect(parseCrtShJson('[]')).toEqual([]);
  });
});

describe('lookupCtLog', () => {
  it('sends the query URL with only the generic headers', async () => {
    const fetchImpl = respond(JSON.stringify(PRECERT_AND_CERT));
    const got = await lookupCtLog(HOST, fetchImpl);
    expect(got).toMatchObject({ ok: true, entries: [{ serial: '4a3f00aa' }] });
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0];
    expect(new URL(url).searchParams.get('q')).toBe(HOST);
    expect(new URL(url).searchParams.get('output')).toBe('json');
    expect(init.headers).toEqual({ 'User-Agent': 'overdeck-ct-watch', Accept: 'application/json' });
  });

  it("treats '[]' as a clean answer", async () => {
    expect(await lookupCtLog(HOST, respond('[]'))).toEqual({ ok: true, entries: [] });
  });

  it('maps a 502 HTML body to http_status', async () => {
    const got = await lookupCtLog(HOST, respond('<html>502 Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }));
    expect(got).toMatchObject({ ok: false, reason: 'http_status' });
  });

  it('maps a 200 HTML body to bad_json', async () => {
    const got = await lookupCtLog(HOST, respond('<html>busy</html>', { headers: { 'content-type': 'text/html' } }));
    expect(got).toMatchObject({ ok: false, reason: 'bad_json' });
  });

  it('maps an oversized body to too_large', async () => {
    const got = await lookupCtLog(HOST, respond('x'.repeat(CT_MAX_BODY_BYTES + 1)));
    expect(got).toMatchObject({ ok: false, reason: 'too_large' });
  });

  it('maps an oversized content-length to too_large', async () => {
    const got = await lookupCtLog(HOST, respond('[]', { headers: { 'content-length': String(CT_MAX_BODY_BYTES + 1) } }));
    expect(got).toMatchObject({ ok: false, reason: 'too_large' });
  });

  it('maps a rejected fetch to network', async () => {
    const got = await lookupCtLog(HOST, async () => {
      throw new Error('getaddrinfo ENOTFOUND crt.sh');
    });
    expect(got).toEqual({ ok: false, reason: 'network', detail: 'getaddrinfo ENOTFOUND crt.sh' });
  });

  it('aborts a fetch that never answers and reports timeout', async () => {
    vi.useFakeTimers();
    const hanging: CtFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    let settled: unknown;
    const pending = lookupCtLog(HOST, hanging).then((r) => (settled = r));
    await vi.advanceTimersByTimeAsync(CT_FETCH_TIMEOUT_MS - 1);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toMatchObject({ ok: false, reason: 'timeout' });
  });
});
