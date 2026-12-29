/** PAN-7826 WI-1: the settings page takes the names of its places from SETTINGS_PLACES. */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SETTINGS_PLACES } from '@overdeck/contracts';
import { renderSettingsPage, stubSettingsDashboard } from './settingsPageFixture';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));
// Every label is changed in the registry, so a name the page writes itself would not match.
vi.mock('@overdeck/contracts', async (importOriginal) => {
  const contracts = await importOriginal<typeof import('@overdeck/contracts')>();
  const renamed = contracts.SETTINGS_PLACES.map((place) => ({ ...place, label: `${place.label} (${place.id})` }));
  return {
    ...contracts,
    SETTINGS_PLACES: renamed,
    settingsPlaceLabel: (id: string) => renamed.find((place) => place.id === id)!.label,
  };
});

beforeEach(() => {
  stubSettingsDashboard();
  vi.stubGlobal('overdeckBridge', {
    isDesktopApp: () => true,
    getDesktopSettings: async () => ({ tray: {}, notifications: {}, autoStart: {} }),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('settings page places (PAN-7826)', () => {
  it('nav, headings and provider rows show the registry names', async () => {
    renderSettingsPage();
    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    const google = SETTINGS_PLACES.find((place) => place.id === 'provider-google')!.label;
    fireEvent.click(screen.getByRole('button', { name: `Expand ${google} details` }));

    expect(within(nav).getAllByRole('button').map((button) => button.textContent)).toEqual(
      SETTINGS_PLACES.filter((place) => !('parent' in place) && !('nav' in place)).map((place) => place.label),
    );
    for (const { id, label } of SETTINGS_PLACES) {
      const element = await waitFor(() => {
        const [found, ...more] = document.querySelectorAll<HTMLElement>(`[id="${id}"]`);
        expect(more, id).toEqual([]);
        expect(found?.dataset.settingsPlace, id).toBe(id);
        return found!;
      });
      // A select carries its name as a label beside it, or as aria-label.
      const named = element.tagName === 'SELECT' ? screen.getByLabelText(label) : within(element.parentElement!).getAllByText(label)[0]!;
      expect(element.contains(named), `${id} shows ${label}`).toBe(true);
    }
  });

  it('Appearance is first in the nav and on the page', async () => {
    renderSettingsPage();
    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    const first = within(nav).getAllByRole('button')[0]!;
    expect(first).toHaveTextContent('Appearance (appearance)');
    expect(first).toHaveAttribute('aria-current', 'true');
    expect(document.querySelector<HTMLElement>('[data-settings-place]')!.dataset.settingsPlace).toBe('appearance');
  });
});
