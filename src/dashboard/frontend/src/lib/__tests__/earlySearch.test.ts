/**
 * PAN-7374: Ctrl+K before the app listens. The boot script of index.html opens a
 * small search box; `lib/earlySearch.ts` hands its scope and text to the app.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { adoptEarlySearchText, claimEarlySearch, discardUnclaimedEarlySearch } from '../earlySearch';

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const html = readFileSync(path.join(frontendRoot, 'index.html'), 'utf8');
const inlineScripts = [...html.matchAll(/<script(?![^>]*\s(?:type|src)=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);

type EarlyWindow = Window & { __panEarlySearch?: { stop: () => void } };

const box = () => document.getElementById('pan-early-search');
const field = () => box()!.querySelector('input')!;
/** A keydown where the user's focus is; false means the script claimed it. */
const press = (key: string, init: KeyboardEventInit = {}) =>
  fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });
const ctrl = (key: 'k' | 'j', init: KeyboardEventInit = {}) =>
  press(key, { code: `Key${key.toUpperCase()}`, ctrlKey: true, ...init });

const bootScript = inlineScripts.find((script) => script.includes('pan-early-search'))!;

beforeEach(() => {
  new Function(bootScript)();
});

afterEach(() => {
  (window as EarlyWindow).__panEarlySearch?.stop();
  box()?.remove();
  vi.restoreAllMocks();
});

describe('early search box', () => {
  it('adds no inline script, so the desktop CSP keeps its three hashes', () => {
    expect(inlineScripts).toHaveLength(3);
  });

  // A script at the end of <body> waits for the built stylesheets and would miss the keys.
  it('listens from a script in <head>', () => {
    expect(html.indexOf('window.__panEarlySearch = {')).toBeLessThan(html.indexOf('</head>'));
  });

  it('opens on Ctrl+K with its input focused', () => {
    expect(ctrl('k')).toBe(false);

    expect(box()).toHaveAttribute('role', 'dialog');
    expect(box()).toHaveAttribute('aria-modal', 'true');
    expect(box()).toHaveAttribute('aria-label', 'Command palette');
    expect(box()!.dataset.scope).toBe('all');
    expect(field()).toHaveFocus();
    expect(field().placeholder).toBe('Search commands, issues, conversations, memory…');
  });

  it('closes on a second Ctrl+K and on Escape', () => {
    ctrl('k');
    ctrl('k');
    expect(box()).toBeNull();

    ctrl('k');
    press('Escape');
    expect(box()).toBeNull();
  });

  it('does nothing on Enter', () => {
    ctrl('k');
    field().value = 'PAN-9131';

    press('Enter');

    expect(field().value).toBe('PAN-9131');
    expect(field()).toHaveFocus();
  });

  it('takes the Conversations scope from Ctrl+J, also when already open', () => {
    ctrl('j');
    expect(box()!.dataset.scope).toBe('conversations');

    box()!.remove();
    ctrl('k');
    field().value = 'abc';
    ctrl('j');
    expect(box()!.dataset.scope).toBe('conversations');
    expect(field().value).toBe('abc');
  });

  it('leaves other combinations alone', () => {
    expect(ctrl('k', { shiftKey: true })).toBe(true);
    expect(ctrl('k', { altKey: true })).toBe(true);
    expect(ctrl('k', { isComposing: true })).toBe(true);
    expect(press('k', { code: 'KeyK', metaKey: true })).toBe(true);
    expect(press('k', { code: 'KeyK' })).toBe(true);
    expect(box()).toBeNull();
  });

  it('uses Meta on a Mac', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');

    expect(ctrl('k')).toBe(true);
    press('k', { code: 'KeyK', metaKey: true });

    expect(box()).not.toBeNull();
  });
});

describe('the handover to the app', () => {
  it('claims the open box and hands its text over once', () => {
    ctrl('j');
    field().value = 'PAN-91';

    expect(claimEarlySearch()).toBe('conversations');
    discardUnclaimedEarlySearch();
    expect(field()).toHaveFocus();

    expect(adoptEarlySearchText()).toBe('PAN-91');
    expect(box()).toBeNull();
    expect(ctrl('k')).toBe(true);
    expect(box()).toBeNull();
    expect(adoptEarlySearchText()).toBe('');
  });

  // The palette mounts a render after the claim. A second Ctrl+K in between
  // toggles it closed again, and only the script can then remove the box.
  it('still closes a claimed box on a second Ctrl+K', () => {
    ctrl('k');
    claimEarlySearch();

    expect(ctrl('k')).toBe(false);
    expect(box()).toBeNull();
  });

  it('stops listening at the claim when no box is open', () => {
    expect(claimEarlySearch()).toBeNull();

    expect(ctrl('k')).toBe(true);
    expect(box()).toBeNull();
  });

  it('removes a box that nothing claimed and stops listening', () => {
    ctrl('k');

    discardUnclaimedEarlySearch();

    expect(box()).toBeNull();
    expect(ctrl('k')).toBe(true);
    expect(box()).toBeNull();
  });

  it('does nothing without a box', () => {
    expect(claimEarlySearch()).toBeNull();
    expect(adoptEarlySearchText()).toBe('');
    expect(() => discardUnclaimedEarlySearch()).not.toThrow();
  });
});
