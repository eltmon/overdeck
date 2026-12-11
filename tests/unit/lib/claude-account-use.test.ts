/**
 * PAN-6360 D-1: the lib seam every use trigger calls.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ClaudeLaunchAccount, ClaudeSignInIdentity } from '../../../src/lib/claude-account.js';
import {
  ensureOnCurrentClaudeAccount,
  MoveForUseTimeoutError,
  registerStrandedSessionMover,
  runInsideAccountMove,
  type ClaudeAccountUseDeps,
} from '../../../src/lib/claude-account-use.js';

const http = vi.hoisted(() => ({ dashboardFetch: vi.fn() }));
vi.mock('../../../src/lib/dashboard-client/agent-credential.js', () => ({ dashboardFetch: http.dashboardFetch }));

const SIGN_IN: ClaudeSignInIdentity = { accountUuid: 'uuid-current', organizationUuid: 'org-current' };
const OLD_STAMP: ClaudeLaunchAccount = { accountUuid: 'uuid-old', organizationUuid: 'org-old', launchedAt: '2026-12-09T10:00:00.000Z' };
const CURRENT_STAMP: ClaudeLaunchAccount = { ...SIGN_IN, launchedAt: '2026-12-09T10:00:00.000Z' };

function deps(stamp: ClaudeLaunchAccount | null, over: Partial<ClaudeAccountUseDeps> = {}): Partial<ClaudeAccountUseDeps> & { askDashboard: ReturnType<typeof vi.fn> } {
  return {
    readSignIn: async () => SIGN_IN,
    readLaunchAccount: async () => stamp,
    askDashboard: vi.fn(async () => ({ outcome: 'moved' as const })),
    ...over,
  } as Partial<ClaudeAccountUseDeps> & { askDashboard: ReturnType<typeof vi.fn> };
}

afterEach(() => {
  registerStrandedSessionMover(null);
});

describe('ensureOnCurrentClaudeAccount, out of process (no registered mover)', () => {
  it('a stamp on the current account is not-stranded with no dashboard call (NFR-1)', async () => {
    const d = deps(CURRENT_STAMP);
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', d)).toEqual({ outcome: 'not-stranded' });
    expect(d.askDashboard).not.toHaveBeenCalled();
  });

  it('no stamp (a non-Claude harness, or a pre-PAN-6352 pane) never asks the dashboard', async () => {
    const d = deps(null);
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', d)).toEqual({ outcome: 'not-stranded' });
    expect(d.askDashboard).not.toHaveBeenCalled();
  });

  it('signed out is not-stranded', async () => {
    const d = deps(OLD_STAMP, { readSignIn: async () => null });
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', d)).toEqual({ outcome: 'not-stranded' });
    expect(d.askDashboard).not.toHaveBeenCalled();
  });

  it('a stamp on another account asks the dashboard and answers its outcome', async () => {
    const d = deps(OLD_STAMP);
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'resume', d)).toEqual({ outcome: 'moved' });
    expect(d.askDashboard).toHaveBeenCalledWith('agent-pan-1', 'resume');
  });

  it('a dashboard that did not answer, or refused (403), is skipped so delivery goes ahead', async () => {
    const d = deps(OLD_STAMP, { askDashboard: async () => null });
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', d)).toEqual({ outcome: 'skipped' });
  });

  it('a client timeout mid-move is failed, not skipped, so the caller does not deliver (FR-8)', async () => {
    const d = deps(OLD_STAMP, { askDashboard: async () => { throw new MoveForUseTimeoutError(); } });
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', d)).toEqual({ outcome: 'failed', error: expect.stringContaining('3 minutes') });
  });

  it('an error in the check is skipped, never thrown', async () => {
    const d = deps(OLD_STAMP, { readSignIn: async () => { throw new Error('unreadable'); } });
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', d)).toEqual({ outcome: 'skipped' });
  });
});

describe('ensureOnCurrentClaudeAccount, in the dashboard', () => {
  it('uses the registered mover without the stamp pre-check (it also covers unstamped panes)', async () => {
    const mover = vi.fn(async () => ({ outcome: 'busy' as const }));
    registerStrandedSessionMover(mover);
    const d = deps(null);

    expect(await ensureOnCurrentClaudeAccount('conv-1', 'composer', d)).toEqual({ outcome: 'busy' });
    expect(mover).toHaveBeenCalledWith('conv-1', 'composer');
    expect(d.askDashboard).not.toHaveBeenCalled();
  });

  it('inside a move it is skipped, so a move never waits on itself', async () => {
    const mover = vi.fn(async () => ({ outcome: 'moved' as const }));
    registerStrandedSessionMover(mover);

    const outcome = await runInsideAccountMove(() => ensureOnCurrentClaudeAccount('agent-pan-1', 'message'));

    expect(outcome).toEqual({ outcome: 'skipped' });
    expect(mover).not.toHaveBeenCalled();
  });
});

describe('ensureOnCurrentClaudeAccount over HTTP (the default askDashboard)', () => {
  const stamped = { readSignIn: async () => SIGN_IN, readLaunchAccount: async () => OLD_STAMP };

  it('posts the key and trigger and answers the dashboard outcome', async () => {
    http.dashboardFetch.mockResolvedValueOnce(new Response(JSON.stringify({ outcome: 'moved' }), { status: 200 }));

    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', stamped)).toEqual({ outcome: 'moved' });
    expect(http.dashboardFetch).toHaveBeenCalledWith('/api/plan-usage/accounts/move-for-use', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ key: 'agent-pan-1', trigger: 'message' }),
    }));
  });

  it('a 403 (an isolated agent\'s token) is skipped', async () => {
    http.dashboardFetch.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', stamped)).toEqual({ outcome: 'skipped' });
  });

  it('a dashboard that is not listening is skipped', async () => {
    http.dashboardFetch.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', stamped)).toEqual({ outcome: 'skipped' });
  });

  it('a connection dropped after the request was sent is failed, so nothing is delivered mid-move', async () => {
    http.dashboardFetch.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }));
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', stamped)).toEqual({
      outcome: 'failed',
      error: 'The connection to the dashboard dropped during the account move',
    });
  });
});
