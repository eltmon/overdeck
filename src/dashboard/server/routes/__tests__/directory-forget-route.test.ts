/** PAN-5888: POST /api/directory/forget removes only this machine; another machine is removed on the account page. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

const SELF = '11111111-2222-4333-8444-555555555555';
const OTHER = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const TWIN = '77777777-7777-4888-9999-aaaaaaaaaaaa';

const mocks = vi.hoisted(() => ({
  send: vi.fn(() => true),
  readAccount: vi.fn(),
}));

vi.mock('../../services/directory-client.js', () => ({
  currentDirectoryClient: () => ({
    isOnline: () => true,
    status: () => ({
      machines: [
        { environmentId: TWIN, label: 'desk' },
        { environmentId: SELF, label: 'desk' },
        { environmentId: OTHER, label: 'vps' },
      ],
    }),
    send: mocks.send,
  }),
}));
vi.mock('../../services/directory-approval.js', () => ({
  currentApprovalService: () => ({}),
  DirectoryApprovalError: class extends Error {},
}));
vi.mock('../../../../lib/environment-identity.js', () => ({
  ensureEnvironmentIdentity: async () => ({ v: 1, environmentId: SELF, label: 'desk', createdAt: '2026-01-01T00:00:00.000Z' }),
}));
vi.mock('../dashboard-auth.js', () => ({ rejectUnsafeDashboardMutationRequest: () => null }));
vi.mock('../../../../lib/account/store.js', () => ({ readAccount: mocks.readAccount }));

function decode(response: { body: unknown }): unknown {
  const payload = response.body as { body: Uint8Array } | null;
  const text = payload?.body ? new TextDecoder().decode(payload.body) : '';
  return text ? JSON.parse(text) : null;
}

async function forget(body: unknown) {
  const { directoryApprovalRouteLayer } = await import('../directory-approval.js');
  const req = HttpServerRequest.fromWeb(
    new Request('http://localhost/api/directory/forget', {
      method: 'POST',
      headers: { Origin: 'http://localhost:3011', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return Effect.runPromise(
    Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(directoryApprovalRouteLayer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, req))),
  );
}

describe('POST /api/directory/forget (PAN-5888)', () => {
  beforeEach(() => {
    mocks.send.mockClear();
    mocks.readAccount.mockReset();
    mocks.readAccount.mockResolvedValue({ baseUrl: 'https://overdeck.ai' });
  });

  it('removes this machine by label or environment id, even when another machine shares its label', async () => {
    for (const body of [{ machine: 'desk' }, { environmentId: SELF }]) {
      const response = await forget(body);
      expect(response.status).toBe(200);
      expect(decode(response)).toEqual({ ok: true, environmentId: SELF, label: 'desk' });
    }
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.send).toHaveBeenCalledWith({ type: 'forget', environmentId: SELF });
  });

  it('refuses another machine with 403 and points at the account page, sending nothing', async () => {
    for (const body of [{ machine: 'vps' }, { environmentId: OTHER }]) {
      const response = await forget(body);
      expect(response.status).toBe(403);
      expect(decode(response)).toEqual({
        error: 'not-self',
        message: 'Remove vps on https://overdeck.ai/account. This machine can only remove itself.',
        manageUrl: 'https://overdeck.ai/account',
      });
    }
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('refuses the twin by environment id, since only this machine may be removed', async () => {
    const response = await forget({ environmentId: TWIN });
    expect(response.status).toBe(403);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('still refuses another machine when the account record cannot be read', async () => {
    mocks.readAccount.mockRejectedValue(new Error('corrupt'));
    const response = await forget({ machine: 'vps' });
    expect(response.status).toBe(403);
    expect(decode(response)).toMatchObject({ error: 'not-self', manageUrl: null, message: 'Remove vps on your overdeck.ai account page. This machine can only remove itself.' });
    expect(mocks.send).not.toHaveBeenCalled();
  });
});
