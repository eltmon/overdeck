/** PAN-5022 WI-4: decoding `prefs-store` (client) and `prefs-ack` (machine). */
import { describe, expect, it } from 'vitest';
import { PREFS_BOX_MAX_CHARS } from '../../../../packages/contracts/src/connect.ts';
import { decodeFrame } from '../../../../services/connect/src/protocol.ts';

const BAD = { ok: false, reason: 'bad_frame' } as const;
const STORE = {
  type: 'prefs-store',
  requestId: '0123456789abcdef0123456789abcdef',
  to: '00000000-0000-4000-9000-000000000001',
  revision: 3,
  box: 'Ym94LWJ5dGVz',
} as const;
const ACK = {
  type: 'prefs-ack',
  id: '0123456789abcdef0123456789abcdef',
  clientId: '00000000-0000-4000-8000-0000000000aa',
} as const;

const store = (over: Record<string, unknown>) => decodeFrame(JSON.stringify({ ...STORE, ...over }), 'client');
const ack = (over: Record<string, unknown>) => decodeFrame(JSON.stringify({ ...ACK, ...over }), 'machine');

describe('prefs-store decoding (PAN-5022 WI-4)', () => {
  it('decodes a valid prefs-store with its known keys only', () => {
    expect(store({ extra: 'dropped', token: 'dropped' })).toEqual({ ok: true, role: 'client', frame: STORE });
    expect(store({ box: 'A'.repeat(PREFS_BOX_MAX_CHARS) })).toMatchObject({ ok: true });
    expect(store({ revision: Number.MAX_SAFE_INTEGER })).toMatchObject({ ok: true });
  });

  it.each([
    ['revision 0', { revision: 0 }],
    ['revision "1"', { revision: '1' }],
    ['revision 1.5', { revision: 1.5 }],
    ['a 2052-character box', { box: 'A'.repeat(2052) }],
    ['a box of length 5', { box: 'AAAAA' }],
    ['an empty box', { box: '' }],
    ['a url-safe box', { box: 'AA-A' }],
    ['an uppercase requestId', { requestId: STORE.requestId.toUpperCase() }],
    ['a non-uuid to', { to: 'env_0123456789abcdef' }],
    ['a missing box', { box: undefined }],
  ])('refuses %s', (_name, over) => {
    expect(store(over)).toEqual(BAD);
  });

  it('refuses prefs-store on a machine socket', () => {
    expect(decodeFrame(JSON.stringify(STORE), 'machine')).toEqual(BAD);
  });
});

describe('prefs-ack decoding (PAN-5022 WI-4)', () => {
  it('decodes a valid prefs-ack with its known keys only', () => {
    expect(ack({ extra: 'dropped' })).toEqual({ ok: true, role: 'machine', frame: ACK });
  });

  it.each([
    ['an uppercase id', { id: ACK.id.toUpperCase() }],
    ['a 31-char id', { id: 'a'.repeat(31) }],
    ['a non-uuid clientId', { clientId: 'phone-1' }],
  ])('refuses %s', (_name, over) => {
    expect(ack(over)).toEqual(BAD);
  });

  it('refuses prefs-ack on a client socket', () => {
    expect(decodeFrame(JSON.stringify(ACK), 'client')).toEqual(BAD);
  });
});
