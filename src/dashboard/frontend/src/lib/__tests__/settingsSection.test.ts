import { describe, expect, it, vi, afterEach } from 'vitest';

import {
  consumePendingSettingsSection,
  openSettingsSection,
  settingsSectionFromHash,
  initialSettingsSection,
  subscribeSettingsSection,
  requestSettingsSection,
  SETTINGS_SECTION_EVENT,
  SETTINGS_SECTION_INTENT_KEY,
} from '../settingsSection';
import { sharedRouteCode } from '../../components/chat/sharing/joinApi';

afterEach(() => {
  sessionStorage.removeItem(SETTINGS_SECTION_INTENT_KEY);
  vi.restoreAllMocks();
});

describe('openSettingsSection (PAN-4869 D9)', () => {
  it('navigates to /settings from another page', () => {
    window.history.replaceState({}, '', '/command-deck');
    const popstateListener = vi.fn();
    window.addEventListener('popstate', popstateListener);

    openSettingsSection('access-tokens');

    expect(window.location.pathname).toBe('/settings');
    expect(popstateListener).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(SETTINGS_SECTION_INTENT_KEY)).toBe('access-tokens');

    window.removeEventListener('popstate', popstateListener);
  });

  it('on /settings does not push history', () => {
    window.history.replaceState({}, '', '/settings');
    const pushStateSpy = vi.spyOn(window.history, 'pushState');
    const eventListener = vi.fn();
    window.addEventListener(SETTINGS_SECTION_EVENT, eventListener);

    openSettingsSection('access-tokens');

    expect(pushStateSpy).toHaveBeenCalledTimes(0);
    expect(eventListener).toHaveBeenCalledTimes(1);
    expect((eventListener.mock.calls[0]![0] as CustomEvent).detail).toBe('access-tokens');

    window.removeEventListener(SETTINGS_SECTION_EVENT, eventListener);
  });
});

describe('settingsSectionFromHash (PAN-6733)', () => {
  it('extracts a lowercase-dash section id from a URL hash', () => {
    expect(settingsSectionFromHash('#provider-openai')).toBe('provider-openai');
    expect(settingsSectionFromHash('#usage')).toBe('usage');
  });

  it('returns null for every non-matching hash', () => {
    expect(settingsSectionFromHash('')).toBeNull();
    expect(settingsSectionFromHash('#')).toBeNull();
    expect(settingsSectionFromHash('#agent=x')).toBeNull();
    expect(settingsSectionFromHash('#Provider-OpenAI')).toBeNull();
    expect(settingsSectionFromHash('#a b')).toBeNull();
  });

  it('never collides with a shared-session route hash', () => {
    expect(sharedRouteCode('#provider-openai')).toBeNull();
  });
});

describe('live settings-section requests (PAN-6770)', () => {
  it('consumes a handled request', () => {
    const onSection = vi.fn();
    const unsubscribe = subscribeSettingsSection(onSection);

    requestSettingsSection('provider-openai');

    expect(onSection).toHaveBeenCalledTimes(1);
    expect(onSection).toHaveBeenCalledWith('provider-openai');
    expect(sessionStorage.getItem(SETTINGS_SECTION_INTENT_KEY)).toBeNull();

    unsubscribe();
  });

  it('a later mount uses the hash once the handled request is consumed', () => {
    const unsubscribe = subscribeSettingsSection(vi.fn());
    requestSettingsSection('provider-openai');
    unsubscribe();

    expect(initialSettingsSection('#usage')).toBe('usage');
  });

  it('a later mount with no hash shows the default once the handled request is consumed', () => {
    const unsubscribe = subscribeSettingsSection(vi.fn());
    requestSettingsSection('provider-openai');
    unsubscribe();

    expect(initialSettingsSection('')).toBeNull();
  });

  it('an unmounted request still wins over the hash on the next mount', () => {
    requestSettingsSection('provider-openai');

    expect(initialSettingsSection('#usage')).toBe('provider-openai');
    expect(consumePendingSettingsSection()).toBe('provider-openai');
    expect(initialSettingsSection('#usage')).toBe('usage');
  });

  it('unsubscribing stops handling live requests', () => {
    const onSection = vi.fn();
    const unsubscribe = subscribeSettingsSection(onSection);
    unsubscribe();

    requestSettingsSection('x');

    expect(onSection).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(SETTINGS_SECTION_INTENT_KEY)).toBe('x');
  });
});
