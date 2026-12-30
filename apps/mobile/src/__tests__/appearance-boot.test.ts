import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_DESIGN_LANGUAGE } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { APPEARANCE_KEY } from '../shell/appearance';
import { applyPhoneTheme, choosePhoneTheme, followMachine, reloadPhoneTheme } from '../shell/phoneTheme';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const html = readFileSync(path.join(appRoot, 'index.html'), 'utf8');

function extractBootScript(): string {
  const scripts = [...html.matchAll(/<script(?![^>]*\stype=)[^>]*>([\s\S]*?)<\/script>/g)];
  const match = scripts.find(([, body]) => body.includes(APPEARANCE_KEY));
  if (!match) throw new Error('appearance boot script not found in index.html');
  return match[1];
}

const bootScript = extractBootScript();

function runBoot() {
  new Function(bootScript)();
}

describe('PAN-5041 appearance boot script', () => {
  let originalMatchMedia: typeof window.matchMedia;

  beforeEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove('dark');
    document.documentElement.removeAttribute('data-theme');
    originalMatchMedia = window.matchMedia;
  });

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
  });

  function stubMatchMedia(matches: boolean) {
    window.matchMedia = () => ({ matches }) as MediaQueryList;
  }

  it("'light' leaves no dark class and mirrors overdeck.ui.theme to 'light'", () => {
    localStorage.setItem(APPEARANCE_KEY, 'light');
    stubMatchMedia(true);

    runBoot();

    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(localStorage.getItem('overdeck.ui.theme')).toBe('light');
  });

  it("'dark' adds the dark class", () => {
    localStorage.setItem(APPEARANCE_KEY, 'dark');
    stubMatchMedia(false);

    runBoot();

    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem('overdeck.ui.theme')).toBe('dark');
  });

  it("'system' with matchMedia dark adds the dark class", () => {
    localStorage.setItem(APPEARANCE_KEY, 'system');
    stubMatchMedia(true);

    runBoot();

    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem('overdeck.ui.theme')).toBe('dark');
  });

  it('a missing key with matchMedia light leaves no dark class', () => {
    stubMatchMedia(false);

    runBoot();

    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(localStorage.getItem('overdeck.ui.theme')).toBe('light');
  });

  it('PAN-7975: the first frame has the theme that was on screen last, in the saved mode, without a network', () => {
    reloadPhoneTheme();
    choosePhoneTheme('kiln');
    localStorage.setItem(APPEARANCE_KEY, 'dark');
    document.documentElement.removeAttribute('data-theme');
    stubMatchMedia(false);

    runBoot();

    expect(document.documentElement.dataset.theme).toBe('kiln');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
  });

  it('PAN-7975: the first frame has the default theme when none was chosen, also after an update of the app', () => {
    stubMatchMedia(false);
    runBoot();
    expect(document.documentElement.dataset.theme).toBe(DEFAULT_DESIGN_LANGUAGE);
  });

  it('PAN-7975: a stored theme that this app does not have is replaced before the first content', () => {
    localStorage.setItem('overdeck.phoneTheme', 'aurora');
    localStorage.setItem('overdeck.ui.designLanguage', 'aurora');
    stubMatchMedia(false);
    runBoot();
    // What main.tsx does before it loads the shell.
    reloadPhoneTheme();
    applyPhoneTheme();
    expect(document.documentElement.dataset.theme).toBe(DEFAULT_DESIGN_LANGUAGE);
  });

  it('PAN-7975: opening another machine changes what the next first frame shows, before the page reloads', () => {
    const [a, b] = ['dev/env-a', 'dev/env-b'];
    localStorage.setItem('overdeck.phoneTheme', 'iris');
    localStorage.setItem('overdeck.phoneTheme.matchComputer', 'on');
    localStorage.setItem('overdeck.phoneTheme.machine', a);
    localStorage.setItem('overdeck.phoneTheme.matched', JSON.stringify({ [a]: 'kiln', [b]: 'kelp' }));
    stubMatchMedia(false);
    reloadPhoneTheme();
    expect(document.documentElement.dataset.theme).toBe('kiln');
    followMachine(b);
    document.documentElement.removeAttribute('data-theme');
    runBoot();
    expect(document.documentElement.dataset.theme).toBe('kelp');
  });
});
