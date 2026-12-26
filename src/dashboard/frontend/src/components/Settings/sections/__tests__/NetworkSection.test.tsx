import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SettingsConfig } from '../../types';
import { SETTINGS_NAV_ITEMS } from '../../settingsPageConstants';
import { NetworkSection } from '../NetworkSection';

const status = vi.hoisted(() => ({ current: undefined as { dataMode: { low: boolean; reason: string | null } } | undefined }));
vi.mock('../../../../lib/networkStatus', () => ({ useNetworkStatus: () => status.current }));
afterEach(() => { status.current = undefined; });

const settings = (network?: SettingsConfig['network']) => ({ api_keys: {}, ...(network ? { network } : {}) }) as unknown as SettingsConfig;

describe('NetworkSection (PAN-7396)', () => {
  it('shows full speed until something else is chosen, and says what each choice does', () => {
    const view = render(<NetworkSection formData={settings()} onSettingsChange={vi.fn()} />);
    expect(screen.getByRole('combobox', { name: 'Save data' })).toHaveValue('normal');
    expect(screen.getByText('Full speed on every connection, hotspots too.')).toBeInTheDocument();
    view.rerender(<NetworkSection formData={settings({ data_mode: 'auto' })} onSettingsChange={vi.fn()} />);
    expect(screen.getByText(/Saves data on an iPhone hotspot/)).toBeInTheDocument();
    view.rerender(<NetworkSection formData={settings({ data_mode: 'low' })} onSettingsChange={vi.fn()} />);
    expect(screen.getByRole('combobox')).toHaveValue('low');
    expect(screen.getByText('Saves data on every connection.')).toBeInTheDocument();
  });

  it('saves the choice and keeps the other settings', () => {
    const save = vi.fn();
    render(<NetworkSection formData={settings()} onSettingsChange={save} />);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'auto' } });
    expect(save).toHaveBeenCalledWith({ api_keys: {}, network: { data_mode: 'auto' } });
  });

  it('says whether data is saved now, and nothing while that is not known', () => {
    const view = render(<NetworkSection formData={settings()} onSettingsChange={vi.fn()} />);
    expect(screen.queryByTestId('network-data-mode-now')).toBeNull();
    status.current = { dataMode: { low: true, reason: 'iPhone hotspot' } };
    view.rerender(<NetworkSection formData={settings()} onSettingsChange={vi.fn()} />);
    expect(screen.getByTestId('network-data-mode-now')).toHaveTextContent('Saving data now: iPhone hotspot.');
  });

  it('has an entry in the navigation', () => {
    expect(SETTINGS_NAV_ITEMS.some(({ id }) => id === 'network')).toBe(true);
  });
});
