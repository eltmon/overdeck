/** PAN-7826 WI-2: what the settings page does when a link to a place is opened. */
import { act, cleanup, renderHook } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestSettingsSection } from '../../../lib/settingsSection';
import { CONTROL_WAIT_MS, LANDED_MARK_MS, useSettingsLanding } from '../useSettingsLanding';

vi.mock('sonner', () => ({ toast: { message: vi.fn(), error: vi.fn(), success: vi.fn() } }));

const JIRA = 'tracker-keys-connect-jira';
let scrolledTo: Array<{ id: string; block: unknown }>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(toast.message).mockClear();
  scrolledTo = [];
  vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function scroll(this: Element, options) {
    scrolledTo.push({ id: this.id, block: (options as ScrollIntoViewOptions).block });
  });
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  window.history.replaceState({}, '', '/');
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const byId = (id: string) => document.getElementById(id)!;
const landed = () => [...document.querySelectorAll('[data-settings-landed]')].map((element) => element.id);
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function openPage(html: string, hash: string) {
  document.body.innerHTML = html;
  window.history.replaceState({}, '', `/settings#${hash}`);
  return renderHook(() => useSettingsLanding());
}

describe('useSettingsLanding (PAN-7826)', () => {
  it('without a section Appearance is active and nothing scrolls', async () => {
    document.body.innerHTML = '<section id="appearance"></section>';
    window.history.replaceState({}, '', '/settings');
    const { result } = renderHook(() => useSettingsLanding());
    expect(result.current.activeSection).toBe('appearance');
    await wait(1000);
    expect(scrolledTo).toEqual([]);
    expect(landed()).toEqual([]);
    expect(document.activeElement).toBe(document.body);
  });

  it('focuses and marks the control and does not click it', async () => {
    const { result } = openPage('<section id="tracker-keys"></section>', JIRA);
    expect(result.current.activeSection).toBe('tracker-keys');
    await wait(1000);
    expect(scrolledTo.at(-1)).toEqual({ id: 'tracker-keys', block: 'start' });

    // The Jira card loads after the section.
    const clicked = vi.fn();
    byId('tracker-keys').innerHTML = `<button id="${JIRA}">Connect Jira</button>`;
    byId(JIRA).addEventListener('click', clicked);
    await wait(1000);
    expect(scrolledTo.at(-1)).toEqual({ id: JIRA, block: 'center' });
    expect(document.activeElement).toBe(byId(JIRA));
    expect(landed()).toEqual([JIRA]);
    expect(clicked).not.toHaveBeenCalled();
    expect(toast.message).not.toHaveBeenCalled();

    // Settled: nothing pulls the page back any more.
    const scrolls = scrolledTo.length;
    await wait(10_000);
    expect(scrolledTo).toHaveLength(scrolls);
  });

  it('focuses a section, and lands again for a live request', async () => {
    const { result } = openPage('<section id="network"></section><section id="usage"></section>', 'network');
    await wait(1000);
    expect(document.activeElement).toBe(byId('network'));
    act(() => requestSettingsSection('usage'));
    await wait(1000);
    expect(result.current.activeSection).toBe('usage');
    expect(document.activeElement).toBe(byId('usage'));
  });

  it('opens a closed details', async () => {
    openPage(`<section id="tracker-keys"><details><summary>More</summary><details><button id="${JIRA}"></button></details></details></section>`, JIRA);
    await wait(1000);
    expect([...document.querySelectorAll('details')].map((details) => details.open)).toEqual([true, true]);
    expect(document.activeElement).toBe(byId(JIRA));
  });

  it('removes the mark after two seconds', async () => {
    openPage('<section id="network"></section>', 'network');
    await wait(240);
    expect(landed()).toEqual(['network']);
    await wait(LANDED_MARK_MS - 1);
    expect(landed()).toEqual(['network']);
    await wait(1);
    expect(landed()).toEqual([]);
  });

  it('falls back to the section and says so', async () => {
    openPage('<section id="tracker-keys"></section>', JIRA);
    await wait(CONTROL_WAIT_MS - 200);
    expect(toast.message).not.toHaveBeenCalled();
    await wait(400);
    expect(toast.message).toHaveBeenCalledExactlyOnceWith('“Connect Jira” is not shown right now. This is where it appears: Tracker Keys.');
    expect(landed()).toEqual(['tracker-keys']);
  });

  it.each(['wheel', 'touchstart', 'pointerdown', 'keydown'])('stops when the person scrolls or acts (%s)', async (type) => {
    openPage('<section id="tracker-keys"></section>', JIRA);
    await wait(500);
    window.dispatchEvent(new Event(type));
    const scrolls = scrolledTo.length;
    byId('tracker-keys').innerHTML = `<button id="${JIRA}"></button>`;
    await wait(10_000);
    expect(scrolledTo).toHaveLength(scrolls);
    expect(landed()).toEqual([]);
    expect(document.activeElement).toBe(document.body);
    expect(toast.message).not.toHaveBeenCalled();
  });

  it('opens the provider row and leaves the focus in its key field', async () => {
    const { result } = openPage('<section id="providers"><div id="provider-openai"><input id="provider-openai-api-key"></div></section>', 'provider-openai');
    expect(result.current.activeSection).toBe('providers');
    expect(result.current.providerFocusRequest?.provider).toBe('openai');
    byId('provider-openai-api-key').focus();
    await wait(1000);
    expect(document.activeElement).toBe(byId('provider-openai-api-key'));
    expect(landed()).toEqual(['provider-openai']);
  });

  it('opens the provider row a control is in', () => {
    const { result } = openPage('', 'provider-google-credential');
    expect(result.current.activeSection).toBe('providers');
    expect(result.current.providerFocusRequest?.provider).toBe('google');
  });

  it('gives up on an id that is not on the page', async () => {
    openPage('', 'no-such-place');
    await wait(3000);
    document.body.innerHTML = '<div id="no-such-place"></div>';
    await wait(3000);
    expect(landed()).toEqual([]);
    expect(toast.message).not.toHaveBeenCalled();
  });
});
