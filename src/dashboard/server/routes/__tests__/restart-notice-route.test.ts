/** PAN-8411: POST /api/system/restart-notice tells live subscribers and stores nothing for replay. */
import { HttpRouter } from 'effect/http';
import { afterAll, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ emitOnly: vi.fn(), append: vi.fn(), appendAsync: vi.fn() }));
vi.mock('../../event-store.js', async (original) => ({
  ...(await original<typeof import('../../event-store.js')>()),
  getEventStore: () => store,
}));

import { restartGateRouteLayer } from '../restart-gate.js';

const web = HttpRouter.toWebHandler(restartGateRouteLayer as never, { disableLogger: true });
afterAll(() => web.dispose());

describe('POST /api/system/restart-notice', () => {
  it('emits one live-only dashboard.lifecycle_started event and answers ok', async () => {
    const response = await web.handler(new Request('http://127.0.0.1/api/system/restart-notice', { method: 'POST' }), undefined as never);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(store.emitOnly).toHaveBeenCalledOnce();
    expect(store.emitOnly).toHaveBeenCalledWith({
      type: 'dashboard.lifecycle_started',
      timestamp: expect.any(String),
      payload: { reason: 'planned restart', trigger: 'planned-restart' },
    });
    expect(store.append).not.toHaveBeenCalled();
    expect(store.appendAsync).not.toHaveBeenCalled();
  });
});
