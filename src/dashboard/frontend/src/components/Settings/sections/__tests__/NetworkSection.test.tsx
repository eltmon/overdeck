import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SettingsConfig } from '../../types';
import { SETTINGS_NAV_ITEMS } from '../../settingsPageConstants';
import { NetworkSection } from '../NetworkSection';

const settings = (network?: SettingsConfig['network']) => ({ api_keys: {}, ...(network ? { network } : {}) }) as unknown as SettingsConfig;

describe('NetworkSection (PAN-7396)', () => {
  it('shows Automatic until something else is chosen, and says what each choice does', () => {
    const view = render(<NetworkSection formData={settings()} onSettingsChange={vi.fn()} />);
    expect(screen.getByRole('combobox', { name: 'Save data' })).toHaveValue('auto');
    expect(screen.getByText(/Saves data on an iPhone hotspot/)).toBeInTheDocument();
    view.rerender(<NetworkSection formData={settings({ data_mode: 'low' })} onSettingsChange={vi.fn()} />);
    expect(screen.getByRole('combobox')).toHaveValue('low');
    expect(screen.getByText('Saves data on every connection.')).toBeInTheDocument();
  });

  it('saves the choice and keeps the other settings', () => {
    const save = vi.fn();
    render(<NetworkSection formData={settings()} onSettingsChange={save} />);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'normal' } });
    expect(save).toHaveBeenCalledWith({ api_keys: {}, network: { data_mode: 'normal' } });
  });

  it('has an entry in the navigation', () => {
    expect(SETTINGS_NAV_ITEMS.some(({ id }) => id === 'network')).toBe(true);
  });
});
