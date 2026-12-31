/** PAN-8034 — the choice "Show agents and cost" is off by default and kept in the browser. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'overdeck:home-agents-and-cost';
/** The module as a new page load gives it. */
async function load() {
  vi.resetModules();
  return (await import('./homeColumns')).useHomeColumns;
}

describe('useHomeColumns', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  it('is off without a stored choice, and stores nothing by itself', async () => {
    expect((await load()).getState().shown).toBe(false);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('keeps the choice over a reload, and leaves no key when it is off', async () => {
    (await load()).getState().setShown(true);
    expect(localStorage.getItem(KEY)).toBe('1');
    const reloaded = await load();
    expect(reloaded.getState().shown).toBe(true);
    reloaded.getState().setShown(false);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect((await load()).getState().shown).toBe(false);
  });

  it.each(['simple', 'advanced'])('is off with the stored mode "%s" of the old Home, and removes that key', async (mode) => {
    localStorage.setItem('overdeck:ui-mode', mode);
    expect((await load()).getState().shown).toBe(false);
    expect(localStorage.getItem('overdeck:ui-mode')).toBeNull();
  });

  it('is off with a storage that throws, and still answers a press', async () => {
    const refuse = () => { throw new Error('denied'); };
    vi.stubGlobal('localStorage', { getItem: refuse, setItem: refuse, removeItem: refuse });
    const store = await load();
    expect(store.getState().shown).toBe(false);
    store.getState().setShown(true);
    expect(store.getState().shown).toBe(true);
  });
});
