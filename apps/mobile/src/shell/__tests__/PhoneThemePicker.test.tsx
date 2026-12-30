import { DESIGN_LANGUAGE_IDS, DESIGN_LANGUAGES, type DesignLanguage } from '@overdeck/contracts';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PhoneSheet } from '../../../../../src/dashboard/frontend/src/components/mobile/PhonePrimitives';
import { readAppearance, useAppearance, writeAppearance } from '../appearance';
import { APPLIED_THEME_KEY, MATCH_COMPUTER_KEY, PHONE_THEME_KEY, phoneTheme, reloadPhoneTheme } from '../phoneTheme';
import { SettingsScreen } from '../SettingsScreen';

const html = document.documentElement;

function Settings() {
  return (
    <SettingsScreen
      account={{ token: 't', deviceId: 'dev-1', label: 'My phone' }}
      machines={[]}
      onForget={() => {}}
      onSignOut={async () => {}}
      onBack={() => {}}
      appearance={useAppearance()}
      onAppearanceChange={writeAppearance}
    />
  );
}

const picker = () => screen.getByRole('radiogroup', { name: 'Overdeck theme' });
const tile = (name: string) => within(picker()).getByRole('radio', { name });
const checked = () => within(picker()).queryAllByRole('radio', { checked: true }).map((el) => el.querySelector('[data-theme]')?.getAttribute('data-theme'));

beforeEach(() => {
  localStorage.clear();
  html.classList.remove('dark');
  reloadPhoneTheme();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('PhoneThemePicker', () => {
  it.each(['light', 'dark'])('ac1: shows each theme of the catalog once in %s mode, each in its own scope', (mode) => {
    html.classList.toggle('dark', mode === 'dark');
    render(<Settings />);

    const tiles = within(picker()).getAllByRole('radio');
    expect(tiles.map((el) => el.querySelector('[data-theme]')?.getAttribute('data-theme'))).toEqual(DESIGN_LANGUAGE_IDS);
    for (const id of DESIGN_LANGUAGE_IDS) {
      const preview = within(tile(DESIGN_LANGUAGES[id].name));
      expect(preview.getByText('Overdeck').closest('.chrome-control')).not.toBeNull();
      expect(preview.getByText('Recent chats').className).toContain('selected-row');
      expect(preview.getByText('New chat').className).toContain('bg-phone-action');
    }
    expect(checked()).toEqual(['broadsheet']);
  });

  it('ac1: a theme that is added to the shared catalog appears without a change on the phone', () => {
    const catalog = DESIGN_LANGUAGES as unknown as Record<string, { name: string; description: string }>;
    catalog.aurora = { name: 'Aurora', description: 'New' };
    DESIGN_LANGUAGE_IDS.push('aurora' as DesignLanguage);
    try {
      render(<Settings />);
      fireEvent.click(tile('Aurora'));
      expect(html.dataset.theme).toBe('aurora');
      expect(checked()).toEqual(['aurora']);
    } finally {
      DESIGN_LANGUAGE_IDS.pop();
      delete catalog.aurora;
    }
  });

  it('ac2: a choice changes the page at once, keeps an open sheet with its draft and focus, and sends nothing', () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    render(
      <>
        <Settings />
        <PhoneSheet title="Reply" onClose={() => {}}>
          <input aria-label="Draft" />
        </PhoneSheet>
      </>,
    );
    const draft = screen.getByLabelText<HTMLInputElement>('Draft');
    fireEvent.change(draft, { target: { value: 'half a sentence' } });
    draft.focus();

    fireEvent.click(tile('Kiln'));

    expect(html.dataset.theme).toBe('kiln');
    // No theme scope between <html> and the sheet, so the sheet has the new theme too.
    expect(screen.getByRole('dialog').closest('[data-theme]')).toBe(html);
    expect(screen.getByLabelText('Draft')).toBe(draft);
    expect(draft.value).toBe('half a sentence');
    expect(document.activeElement).toBe(draft);
    expect(fetch).not.toHaveBeenCalled();
    expect(localStorage.getItem(PHONE_THEME_KEY)).toBe('kiln');
    // What the shared useDesignLanguage module applies when it loads.
    expect(localStorage.getItem(APPLIED_THEME_KEY)).toBe('kiln');
  });

  it('ac3: System, Light and Dark keep the theme, and a theme keeps the mode', () => {
    render(<Settings />);
    fireEvent.click(tile('Iris'));
    for (const [name, value] of [['Dark', 'dark'], ['Light', 'light'], ['System', 'system']] as const) {
      fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Appearance' })).getByRole('radio', { name: new RegExp(`^${name}`) }));
      expect(readAppearance()).toBe(value);
      expect(phoneTheme().manual).toBe('iris');
      expect(html.dataset.theme).toBe('iris');
    }
    writeAppearance('dark');
    fireEvent.click(tile('Kelp'));
    expect(readAppearance()).toBe('dark');
  });

  it('ac3: a choice while the phone matches the computer goes back to this phone', () => {
    localStorage.setItem(PHONE_THEME_KEY, 'iris');
    localStorage.setItem(MATCH_COMPUTER_KEY, 'on');
    reloadPhoneTheme();
    render(<Settings />);
    expect(checked()).toEqual([]);

    fireEvent.click(tile('Rosewood'));

    expect(phoneTheme()).toMatchObject({ manual: 'rosewood', matchComputer: false });
    expect(localStorage.getItem(MATCH_COMPUTER_KEY)).toBe('off');
    expect(checked()).toEqual(['rosewood']);
  });

  it('a stored theme that the catalog does not have becomes the default', () => {
    localStorage.setItem(PHONE_THEME_KEY, 'constructor');
    reloadPhoneTheme();
    expect(phoneTheme().manual).toBe('broadsheet');
    expect(html.dataset.theme).toBe('broadsheet');
  });
});
