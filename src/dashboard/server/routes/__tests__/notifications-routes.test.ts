/**
 * PAN-6264: the machine-wide notification pause routes — the status and the
 * write. The pause store and the dashboard-mutation guard are mocked.
 */
import type { NotificationPauseStatus } from '@overdeck/contracts';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  readNotificationPause: vi.fn(),
  writeNotificationPause: vi.fn(),
  rejectUnsafeDashboardMutationRequest: vi.fn((): unknown => null),
}));

vi.mock('../../../../lib/notifications/pause.js', () => ({
  readNotificationPause: mocks.readNotificationPause,
  writeNotificationPause: mocks.writeNotificationPause,
}));
vi.mock('../dashboard-auth.js', () => ({
  rejectUnsafeDashboardMutationRequest: mocks.rejectUnsafeDashboardMutationRequest,
}));

import { jsonResponse } from '../../http-helpers.js';
import { notificationsRouteLayer } from '../notifications.js';

async function call(method: 'GET' | 'POST', path: string, body?: string) {
  const request = HttpServerRequest.fromWeb(
    new Request(`http://localhost${path}`, { method, ...(body === undefined ? {} : { body }) }),
  );
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(notificationsRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const payload = (response as { body: { body?: Uint8Array } }).body;
  const text = payload?.body ? new TextDecoder().decode(payload.body) : '';
  return { status: (response as { status?: number }).status ?? 200, json: text ? JSON.parse(text) : null };
}

const NOT_PAUSED: NotificationPauseStatus = { paused: false, until: null };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rejectUnsafeDashboardMutationRequest.mockReturnValue(null);
  mocks.readNotificationPause.mockReturnValue(NOT_PAUSED);
});

describe('GET /api/notifications/pause', () => {
  it('returns the mocked status', async () => {
    const status: NotificationPauseStatus = { paused: true, until: null };
    mocks.readNotificationPause.mockReturnValue(status);
    const res = await call('GET', '/api/notifications/pause');
    expect(res.status).toBe(200);
    expect(res.json).toEqual(status);
  });
});

describe('POST /api/notifications/pause', () => {
  it('writes an indefinite pause and returns the new status', async () => {
    const status: NotificationPauseStatus = { paused: true, until: null };
    mocks.writeNotificationPause.mockReturnValue(status);
    const res = await call('POST', '/api/notifications/pause', JSON.stringify({ paused: true, until: null }));
    expect(res.status).toBe(200);
    expect(res.json).toEqual(status);
    expect(mocks.writeNotificationPause).toHaveBeenCalledWith({ paused: true, until: null });
  });

  it('answers 400 for an unparseable until and never writes', async () => {
    const res = await call('POST', '/api/notifications/pause', JSON.stringify({ paused: true, until: 'yesterday' }));
    expect(res.status).toBe(400);
    expect(res.json).toEqual({ error: 'until must be an ISO-8601 time' });
    expect(mocks.writeNotificationPause).not.toHaveBeenCalled();
  });

  it('answers 403 when the mutation guard rejects it, and never writes', async () => {
    mocks.rejectUnsafeDashboardMutationRequest.mockReturnValue(
      jsonResponse({ error: 'Invalid origin' }, { status: 403 }),
    );
    const res = await call('POST', '/api/notifications/pause', JSON.stringify({ paused: false }));
    expect(res.status).toBe(403);
    expect(mocks.writeNotificationPause).not.toHaveBeenCalled();
  });
});
