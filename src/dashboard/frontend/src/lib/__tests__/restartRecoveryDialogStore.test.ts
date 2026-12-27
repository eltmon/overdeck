/**
 * PAN-5803: the restart-recovery dialog store, its incident helpers, and the
 * selection-aware POST.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { postBackendRestartRecovery } from '../backendRestartRecovery';
import {
  deselectedFor,
  forgetIncidentSeen,
  incidentIdOf,
  isIncidentSeen,
  markIncidentSeen,
  SEEN_INCIDENT_STORAGE_KEY,
  useRestartRecoveryDialogStore,
} from '../restartRecoveryDialogStore';

beforeEach(() => {
  window.localStorage.removeItem(SEEN_INCIDENT_STORAGE_KEY);
  useRestartRecoveryDialogStore.getState().close();
  useRestartRecoveryDialogStore.getState().clearSelection();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('incident helpers', () => {
  it('names an incident by cause and loss time, and none without a loss time', () => {
    expect(incidentIdOf({ cause: 'reboot', lostAt: 'T1' })).toBe('reboot:T1');
    expect(incidentIdOf({ cause: 'reboot', lostAt: null })).toBeNull();
    expect(incidentIdOf(null)).toBeNull();
  });

  it('remembers the last seen incident; a different one reads unseen', () => {
    expect(isIncidentSeen('reboot:T1')).toBe(false);
    markIncidentSeen('reboot:T1');
    expect(isIncidentSeen('reboot:T1')).toBe(true);
    expect(isIncidentSeen('reboot:T2')).toBe(false);
    expect(isIncidentSeen(null)).toBe(false);
  });
});

describe('forgetIncidentSeen (PAN-7512)', () => {
  it('removes the mark only when it names this incident', () => {
    markIncidentSeen('reboot:T1');
    forgetIncidentSeen('reboot:T2');
    forgetIncidentSeen(null);
    expect(isIncidentSeen('reboot:T1')).toBe(true);
    forgetIncidentSeen('reboot:T1');
    expect(window.localStorage.getItem(SEEN_INCIDENT_STORAGE_KEY)).toBeNull();
  });
});

describe('a dialog that opened by itself (PAN-7512)', () => {
  const state = () => useRestartRecoveryDialogStore.getState();

  it('is marked so until a person opens it, checks something or keeps it', () => {
    state().openByItself();
    expect([state().open, state().byItself]).toEqual([true, true]);
    for (const act of [
      () => state().openDialog(),
      () => state().keepOpen(),
      () => state().setDeselected('reboot:T1', new Set()),
      () => state().setIdleSelected('reboot:T1', new Set()),
      () => state().close(),
    ]) {
      state().close();
      state().openByItself();
      act();
      expect(state().byItself).toBe(false);
    }
  });

  it('does not take over a dialog that is open already', () => {
    state().openDialog();
    state().openByItself();
    expect([state().open, state().byItself]).toEqual([true, false]);
  });
});

describe('dialog store', () => {
  it('opens and closes', () => {
    useRestartRecoveryDialogStore.getState().openDialog();
    expect(useRestartRecoveryDialogStore.getState().open).toBe(true);
    useRestartRecoveryDialogStore.getState().close();
    expect(useRestartRecoveryDialogStore.getState().open).toBe(false);
  });

  it('keeps the selection across close, for the same incident only', () => {
    useRestartRecoveryDialogStore.getState().setDeselected('reboot:T1', new Set(['conversation:a']));
    useRestartRecoveryDialogStore.getState().close();
    expect([...deselectedFor(useRestartRecoveryDialogStore.getState(), 'reboot:T1')]).toEqual(['conversation:a']);
    expect(deselectedFor(useRestartRecoveryDialogStore.getState(), 'reboot:T2').size).toBe(0);
  });

  it('clearSelection empties the kept selection', () => {
    useRestartRecoveryDialogStore.getState().setDeselected('reboot:T1', new Set(['conversation:a']));
    useRestartRecoveryDialogStore.getState().clearSelection();
    expect(deselectedFor(useRestartRecoveryDialogStore.getState(), 'reboot:T1').size).toBe(0);
  });
});

describe('postBackendRestartRecovery', () => {
  it('sends the selection as a JSON body for resume-all', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await postBackendRestartRecovery('resume-all', { conversations: ['a'], agents: [] })).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith('/api/backend-restart-recovery/resume-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversations: ['a'], agents: [] }),
    });
  });

  it('sends the selection for later (PAN-7512)', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await postBackendRestartRecovery('later', { conversations: ['a'], agents: [] });
    expect(fetchMock).toHaveBeenCalledWith('/api/backend-restart-recovery/later', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversations: ['a'], agents: [] }),
    });
  });

  it('sends no body for resume-all without a selection, stop and dismiss', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await postBackendRestartRecovery('resume-all');
    await postBackendRestartRecovery('stop');
    await postBackendRestartRecovery('dismiss', { conversations: ['a'], agents: [] });
    expect(fetchMock.mock.calls).toEqual([
      ['/api/backend-restart-recovery/resume-all', { method: 'POST' }],
      ['/api/backend-restart-recovery/stop', { method: 'POST' }],
      ['/api/backend-restart-recovery/dismiss', { method: 'POST' }],
    ]);
  });

  it('answers the route error text', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'No Resume all run is in progress' }), { status: 409 })));
    expect(await postBackendRestartRecovery('stop')).toBe('No Resume all run is in progress');
  });
});
