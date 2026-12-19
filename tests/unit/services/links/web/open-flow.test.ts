import { describe, expect, it } from 'vitest';

import {
  FORGOTTEN_TEXT,
  forgetOrigin,
  homeStatus,
  type KeyValueStore,
  planOpen,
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
