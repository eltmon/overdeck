import { describe, expect, it } from 'vitest';

import {
  chooseDesktop,
  DESKTOP_SAVED_TEXT,
  FORGOTTEN_TEXT,
  forgetOrigin,
  homeStatus,
  type KeyValueStore,
  planOpen,
  readDesktopChoice,
  readSavedOrigin,
  SAVED_TEXT,
  saveOrigin,
  STORAGE_BLOCKED_TEXT,
  submitOrigin,
} from '../../../../../services/links/web/open-flow.ts';

function memoryStore(initial: Record<string, string> = {}): KeyValueStore {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function throwingStore(): KeyValueStore {
  return {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
    removeItem: () => {
      throw new Error('blocked');
    },
  };
}

describe('planOpen', () => {
  it('forwards to the saved origin when one is set', () => {
    const plan = planOpen('#repo=github.com%2Facme%2Fwidget&path=src%2Fapp.ts&line=7', 'http://localhost:4000');
    expect(plan).toMatchObject({
      kind: 'forward',
      url: 'http://localhost:4000/open?repo=github.com%2Facme%2Fwidget&path=src%2Fapp.ts&line=7',
    });
  });

  it('asks for an address when none is saved', () => {
    const plan = planOpen('#repo=github.com%2Facme%2Fwidget&path=src%2Fapp.ts&line=7', null);
    expect(plan).toMatchObject({
      kind: 'choose',
      suggestion: 'http://localhost:3011',
      target: 'Open src/app.ts, line 7 from github.com/acme/widget in your Overdeck.',
    });
  });

  it('never forwards to a dashboard named in the hash itself', () => {
    const plan = planOpen('#repo=github.com%2Fo%2Fr&dashboard=https%3A%2F%2Fevil.test', 'https://overdeck.localhost');
    expect(plan.kind).toBe('forward');
    const url = plan.kind === 'forward' ? plan.url : '';
    expect(url.startsWith('https://overdeck.localhost/open?')).toBe(true);
    expect(url).not.toContain('evil.test');
  });

  it('is invalid for an empty, bare or unsafe hash', () => {
    expect(planOpen('', 'http://localhost:3011').kind).toBe('invalid');
    expect(planOpen('#', 'http://localhost:3011').kind).toBe('invalid');
    expect(planOpen('#repo=x&path=..%2Fetc', 'http://localhost:3011').kind).toBe('invalid');
  });
});

describe('submitOrigin', () => {
  it('accepts a pasted address and reduces it to its origin', () => {
    expect(submitOrigin('https://overdeck.localhost/command-deck/x')).toEqual({
      ok: true,
      origin: 'https://overdeck.localhost',
    });
  });

  it('rejects an unsafe or scheme-less address with the exact error text', () => {
    const error = 'Enter an address that starts with http:// or https://, such as http://localhost:3011.';
    expect(submitOrigin('javascript:alert(1)')).toEqual({ ok: false, error });
    expect(submitOrigin('localhost:3011')).toEqual({ ok: false, error });
  });
});

describe('readSavedOrigin', () => {
  it('returns null for an unsafe or non-origin stored value', () => {
    expect(readSavedOrigin(memoryStore({ 'overdeck.links.dashboardOrigin': 'javascript:alert(1)' }))).toBeNull();
    expect(readSavedOrigin(memoryStore({ 'overdeck.links.dashboardOrigin': 'http://localhost:4000/x' }))).toBeNull();
  });

  it('returns the stored value when it is already a normalized origin', () => {
    expect(readSavedOrigin(memoryStore({ 'overdeck.links.dashboardOrigin': 'http://localhost:4000' }))).toBe(
      'http://localhost:4000',
    );
  });

  it('returns null when the store throws', () => {
    expect(readSavedOrigin(throwingStore())).toBeNull();
  });
});

describe('saveOrigin and forgetOrigin', () => {
  it('return false when the store throws', () => {
    expect(saveOrigin(throwingStore(), 'http://localhost:4000')).toBe(false);
    expect(forgetOrigin(throwingStore())).toBe(false);
  });

  it('round-trip through a working store', () => {
    const store = memoryStore();
    expect(saveOrigin(store, 'http://localhost:4000')).toBe(true);
    expect(readSavedOrigin(store)).toBe('http://localhost:4000');
    expect(forgetOrigin(store)).toBe(true);
    expect(readSavedOrigin(store)).toBeNull();
  });
});

describe('home page texts', () => {
  it('describes the saved and unsaved states', () => {
    expect(homeStatus('http://localhost:4000')).toBe('Overdeck links you open in this browser go to http://localhost:4000.');
    expect(homeStatus(null)).toBe('This browser has no Overdeck address yet. The first link you open asks for it.');
  });

  it('exposes the saved/forgotten/blocked texts', () => {
    expect(SAVED_TEXT('http://localhost:4000')).toBe('Saved. Overdeck links in this browser now open at http://localhost:4000.');
    expect(FORGOTTEN_TEXT).toBe('Forgotten. The next Overdeck link you open asks for the address again.');
    expect(STORAGE_BLOCKED_TEXT).toBe("This browser didn't let the page remember the address.");
  });
});

describe('desktop choice (PAN-6723)', () => {
  const HASH = '#repo=github.com%2Facme%2Fwidget&path=src%2Fapp.ts&line=7';
  const DESKTOP_URL = 'overdeck://open?repo=github.com%2Facme%2Fwidget&path=src%2Fapp.ts&line=7';

  it('hands the link to the desktop app, ahead of a saved address', () => {
    expect(planOpen(HASH, 'http://localhost:4000', true)).toEqual({
      kind: 'desktop',
      url: DESKTOP_URL,
      status: 'Opening src/app.ts, line 7 from github.com/acme/widget in the Overdeck desktop app…',
    });
  });

  it('offers the desktop link alongside the address form', () => {
    expect(planOpen(HASH, null)).toMatchObject({ kind: 'choose', desktopUrl: DESKTOP_URL });
  });

  it('never carries a dashboard named in the hash into the desktop link', () => {
    const plan = planOpen('#repo=github.com%2Fo%2Fr&dashboard=https%3A%2F%2Fevil.test', null, true);
    expect(plan.kind).toBe('desktop');
    expect(plan.kind === 'desktop' ? plan.url : '').not.toContain('evil.test');
  });

  it('stays invalid for a bare hash', () => {
    expect(planOpen('#', null, true).kind).toBe('invalid');
  });

  it('is replaced by a saved address and cleared by forget', () => {
    const store = memoryStore();
    expect(chooseDesktop(store)).toBe(true);
    expect(readDesktopChoice(store)).toBe(true);
    expect(saveOrigin(store, 'http://localhost:4000')).toBe(true);
    expect(readDesktopChoice(store)).toBe(false);
    expect(readSavedOrigin(store)).toBe('http://localhost:4000');
    expect(chooseDesktop(store)).toBe(true);
    expect(forgetOrigin(store)).toBe(true);
    expect(readDesktopChoice(store)).toBe(false);
    expect(readSavedOrigin(store)).toBeNull();
  });

  it('reads and saves nothing when storage throws', () => {
    expect(readDesktopChoice(throwingStore())).toBe(false);
    expect(chooseDesktop(throwingStore())).toBe(false);
  });

  it('describes the desktop choice on the home page', () => {
    const text = 'Overdeck links you open in this browser go to the Overdeck desktop app.';
    expect(homeStatus(null, true)).toBe(text);
    expect(homeStatus('http://localhost:4000', true)).toBe(text);
    expect(DESKTOP_SAVED_TEXT).toBe('Saved. Overdeck links in this browser now open in the Overdeck desktop app.');
  });
});
