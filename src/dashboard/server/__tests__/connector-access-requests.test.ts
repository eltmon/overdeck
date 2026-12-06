/**
 * PAN-5686 M-3: the in-memory connector access-request store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetConnectorAccessRequestsForTests,
  canAdmitConnectorRequest,
  CONNECTOR_ACCESS_REQUEST_TTL_MS,
  type ConnectorAccessRequestBody,
  decideConnectorAccessRequest,
  forgetConnectorAccessRequest,
  listPendingConnectorAccessRequests,
  MAX_PENDING_CONNECTOR_ACCESS_REQUESTS,
  submitConnectorAccessRequest,
} from '../connector-access-requests.js';

const KEY = 'aa'.repeat(32);
const OTHER_KEY = 'bb'.repeat(32);
const START = Date.parse('2026-12-01T12:00:00.000Z');

const requestId = (n: number): string => n.toString(16).padStart(32, '0');
const clientId = (n: number): string => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;

function body(overrides: Partial<ConnectorAccessRequestBody> = {}): ConnectorAccessRequestBody {
  return { clientId: clientId(1), name: 'Hermes', platform: 'hermes', scopes: ['read:state', 'read:conversations', 'tell'], ...overrides };
}

function submit(id: string, overrides: { keyHex?: string; body?: Partial<ConnectorAccessRequestBody> } = {}) {
  return submitConnectorAccessRequest({ requestId: id, keyHex: overrides.keyHex ?? KEY, code: '123 456', body: body(overrides.body) });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  _resetConnectorAccessRequestsForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('connector access requests', () => {
  it('created → pending → approve → approved → forget → unknown', () => {
    expect(submit(requestId(1))).toEqual({ kind: 'created' });
    expect(listPendingConnectorAccessRequests()).toEqual([
      {
        id: requestId(1),
        name: 'Hermes',
        platform: 'hermes',
        scopes: ['read:state', 'read:conversations', 'tell'],
        code: '123 456',
        createdAt: '2026-12-01T12:00:00.000Z',
        expiresAt: '2026-12-01T12:30:00.000Z',
      },
    ]);
    expect(submit(requestId(1))).toEqual({ kind: 'pending' });

    expect(decideConnectorAccessRequest(requestId(1), 'approve')).toBe('ok');
    expect(decideConnectorAccessRequest(requestId(1), 'deny')).toBe('not-pending');
    expect(listPendingConnectorAccessRequests()).toEqual([]);

    const approved = submit(requestId(1));
    expect(approved).toMatchObject({ kind: 'approved', request: { id: requestId(1), keyHex: KEY, name: 'Hermes', status: 'approved' } });
    forgetConnectorAccessRequest(requestId(1));
    expect(decideConnectorAccessRequest(requestId(1), 'approve')).toBe('unknown');
    // The id is gone: the next POST would create a fresh request.
    expect(submit(requestId(1))).toEqual({ kind: 'created' });
  });

  it('deny → denied once, then unknown', () => {
    submit(requestId(1));
    expect(decideConnectorAccessRequest(requestId(1), 'deny')).toBe('ok');
    expect(submit(requestId(1))).toEqual({ kind: 'denied' });
    expect(decideConnectorAccessRequest(requestId(1), 'deny')).toBe('unknown');
  });

  it('answers key-mismatch for a known id from another key, whatever its state', () => {
    submit(requestId(1));
    expect(submit(requestId(1), { keyHex: OTHER_KEY })).toEqual({ kind: 'key-mismatch' });
    decideConnectorAccessRequest(requestId(1), 'approve');
    expect(submit(requestId(1), { keyHex: OTHER_KEY })).toEqual({ kind: 'key-mismatch' });
    // The rightful key still collects it.
    expect(submit(requestId(1))).toMatchObject({ kind: 'approved' });
  });

  it('refuses a sixth new request through both canAdmit and submit, but admits live ids', () => {
    for (let n = 1; n <= MAX_PENDING_CONNECTOR_ACCESS_REQUESTS; n += 1) {
      expect(canAdmitConnectorRequest(requestId(n))).toBe(true);
      expect(submit(requestId(n), { body: { clientId: clientId(n) } })).toEqual({ kind: 'created' });
    }
    expect(canAdmitConnectorRequest(requestId(6))).toBe(false);
    expect(submit(requestId(6), { body: { clientId: clientId(6) } })).toEqual({ kind: 'full' });
    expect(canAdmitConnectorRequest(requestId(3))).toBe(true);
    expect(listPendingConnectorAccessRequests()).toHaveLength(MAX_PENDING_CONNECTOR_ACCESS_REQUESTS);

    // A decided request no longer counts as pending, so a new one fits.
    decideConnectorAccessRequest(requestId(2), 'approve');
    expect(canAdmitConnectorRequest(requestId(6))).toBe(true);
    // The approved request stays admissible so its connector can collect the token.
    expect(canAdmitConnectorRequest(requestId(2))).toBe(true);
  });

  it('a new request from the same clientId replaces its earlier pending one', () => {
    submit(requestId(1));
    vi.advanceTimersByTime(1_000);
    expect(submit(requestId(2))).toEqual({ kind: 'created' });
    expect(listPendingConnectorAccessRequests().map((request) => request.id)).toEqual([requestId(2)]);
    expect(decideConnectorAccessRequest(requestId(1), 'approve')).toBe('unknown');
  });

  it('lists pending requests oldest first', () => {
    submit(requestId(1), { body: { clientId: clientId(1) } });
    vi.advanceTimersByTime(1_000);
    submit(requestId(2), { body: { clientId: clientId(2) } });
    expect(listPendingConnectorAccessRequests().map((request) => request.id)).toEqual([requestId(1), requestId(2)]);
  });

  it('expires a request after 30 minutes: decide answers unknown and the slot is free', () => {
    for (let n = 1; n <= MAX_PENDING_CONNECTOR_ACCESS_REQUESTS; n += 1) submit(requestId(n), { body: { clientId: clientId(n) } });
    expect(canAdmitConnectorRequest(requestId(6))).toBe(false);

    vi.advanceTimersByTime(CONNECTOR_ACCESS_REQUEST_TTL_MS - 1);
    expect(decideConnectorAccessRequest(requestId(1), 'approve')).toBe('ok');

    vi.advanceTimersByTime(1);
    expect(decideConnectorAccessRequest(requestId(2), 'approve')).toBe('unknown');
    expect(canAdmitConnectorRequest(requestId(6))).toBe(true);
    expect(listPendingConnectorAccessRequests()).toEqual([]);
    // An approved request that expired before collection is gone too.
    expect(submit(requestId(1))).toEqual({ kind: 'created' });
  });

  it('never lets a later body change the stored name, platform or scopes', () => {
    submit(requestId(1), { body: { scopes: ['tell'] } });
    expect(submit(requestId(1), { body: { name: 'Other', platform: 'other', scopes: ['read:state', 'operate', 'approve'] } })).toEqual({
      kind: 'pending',
    });
    expect(listPendingConnectorAccessRequests()[0]).toMatchObject({ name: 'Hermes', platform: 'hermes', scopes: ['read:state', 'tell'] });
  });
});
