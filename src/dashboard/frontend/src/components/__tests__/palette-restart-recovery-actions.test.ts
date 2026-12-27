import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { toastFn } = vi.hoisted(() => ({ toastFn: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastFn }));

import { useRestartRecoveryDialogStore } from '../../lib/restartRecoveryDialogStore';
import {
  COULD_NOT_CHECK,
  NOTHING_TO_RESUME,
  openRestartRecoveryFromPalette,
  restartRecoveryPaletteActions,
} from '../palette-restart-recovery-actions';

beforeEach(() => {
  toastFn.mockClear();
  useRestartRecoveryDialogStore.getState().close();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('restartRecoveryPaletteActions', () => {
  it('returns one row in Actions', () => {
    const [action, ...rest] = restartRecoveryPaletteActions();
    expect(rest).toEqual([]);
    expect(action).toMatchObject({
      id: 'review-restart-recovery',
      label: 'Review restart recovery…',
      group: 'Actions',
    });
  });
});

describe('openRestartRecoveryFromPalette', () => {
  it('opens the dialog and toasts nothing when an offer exists', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      lostAt: '2026-12-01T00:00:00.000Z',
      cause: 'reboot',
      conversations: [{ name: 'c1', title: null }, { name: 'c2', title: null }],
      agents: [],
      run: null,
    }), { status: 200 })));
    await openRestartRecoveryFromPalette();
    expect(useRestartRecoveryDialogStore.getState().open).toBe(true);
    expect(toastFn).not.toHaveBeenCalled();
  });

  it('opens the dialog for idle conversations alone, which have no top-bar control (PAN-7512)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      lostAt: '2026-12-01T00:00:00.000Z',
      cause: 'shutdown',
      conversations: [],
      agents: [],
      idle: [{ name: 'i1', title: null }],
      run: null,
    }), { status: 200 })));
    await openRestartRecoveryFromPalette();
    expect(useRestartRecoveryDialogStore.getState().open).toBe(true);
    expect(toastFn).not.toHaveBeenCalled();
  });

  it('toasts NOTHING_TO_RESUME for an empty offer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      lostAt: null,
      cause: 'backend-restart',
      conversations: [],
      agents: [],
      run: null,
    }), { status: 200 })));
    await openRestartRecoveryFromPalette();
    expect(useRestartRecoveryDialogStore.getState().open).toBe(false);
    expect(toastFn).toHaveBeenCalledWith(NOTHING_TO_RESUME);
  });

  it('toasts COULD_NOT_CHECK on an HTTP 500', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('error', { status: 500 })));
    await openRestartRecoveryFromPalette();
    expect(useRestartRecoveryDialogStore.getState().open).toBe(false);
    expect(toastFn).toHaveBeenCalledWith(COULD_NOT_CHECK);
  });
});
