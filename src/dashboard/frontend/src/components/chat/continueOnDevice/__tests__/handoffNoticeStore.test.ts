import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// PAN-7815: a browser that ran zustand 4 keeps its handoff notices under zustand 5.
describe('saved handoff notices', () => {
  beforeEach(() => { vi.resetModules(); });
  afterEach(() => { localStorage.clear(); });

  it('reads an entry that zustand 4.5.7 wrote', async () => {
    const notices = { 'conv-a': { at: '2026-12-01T10:00:00.000Z' } };
    localStorage.setItem('overdeck:handoff-notices', JSON.stringify({ state: { notices }, version: 0 }));

    const { useHandoffNoticeStore } = await import('../handoffNoticeStore');

    expect(useHandoffNoticeStore.getState().notices).toEqual(notices);
  });
});
