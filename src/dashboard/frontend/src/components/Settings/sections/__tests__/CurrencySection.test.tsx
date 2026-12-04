import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingsConfig } from '../../types';
import { useDisplayCurrencyStore } from '../../../../lib/displayCurrency';
import { CurrencySection } from '../CurrencySection';

function settings(display?: SettingsConfig['display']): SettingsConfig {
  return {
    models: {
      providers: {
        anthropic: true, openai: false, google: false, minimax: false, zai: false,
        kimi: false, mimo: false, openrouter: false, nous: false, dashscope: false,
      },
    },
    api_keys: {},
    ...(display ? { display } : {}),
  };
}

beforeEach(() => {
  useDisplayCurrencyStore.setState({ response: null });
});

describe('CurrencySection (ac1)', () => {
  it('saves the selected currency through onSettingsChange and preserves other keys', () => {
    const onSettingsChange = vi.fn();
    render(<CurrencySection formData={settings()} onSettingsChange={onSettingsChange} />);

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'EUR' } });

    expect(onSettingsChange).toHaveBeenCalledTimes(1);
    const [next] = onSettingsChange.mock.calls[0];
    expect(next.display.currency).toBe('EUR');
    expect(next.api_keys).toEqual({});
    expect(next.models).toEqual(settings().models);
  });
});

describe('CurrencySection (ac2)', () => {
  it('shows the resolved rate and ECB date for a good rate', () => {
    useDisplayCurrencyStore.setState({
      response: {
        currency: 'EUR', usdRate: 0.92362, requestedCurrency: 'EUR', fallbackReason: null, rateDate: '2026-12-03',
        configuredLocale: 'de-DE', localeInvalid: false, fetchedAt: '2026-12-03T06:00:00.000Z',
      },
    });
    render(<CurrencySection formData={settings({ currency: 'EUR', locale: 'de-DE' })} onSettingsChange={vi.fn()} />);

    expect(screen.getByText('1 USD = 0.9236 EUR · ECB rate of 2026-12-03')).toBeInTheDocument();
  });
});

describe('CurrencySection (ac3)', () => {
  it('shows the fallback reason when there is no exchange rate', () => {
    useDisplayCurrencyStore.setState({
      response: {
        currency: 'USD', usdRate: 1, requestedCurrency: 'EUR', fallbackReason: 'no-rate', rateDate: null,
        configuredLocale: null, localeInvalid: false, fetchedAt: null,
      },
    });
    render(<CurrencySection formData={settings({ currency: 'EUR' })} onSettingsChange={vi.fn()} />);

    const text = screen.getByText(/No exchange rate available/);
    expect(text.textContent).toContain('No exchange rate available');
    expect(text.textContent).toContain('amounts show in USD');
  });

  it('warns when the configured locale is invalid', () => {
    useDisplayCurrencyStore.setState({
      response: {
        currency: 'USD', usdRate: 1, requestedCurrency: 'USD', fallbackReason: null, rateDate: null,
        configuredLocale: null, localeInvalid: true, fetchedAt: null,
      },
    });
    render(<CurrencySection formData={settings()} onSettingsChange={vi.fn()} />);

    expect(screen.getByText('Locale not recognized; using the browser locale.')).toBeInTheDocument();
  });
});

const SETTINGS_PAGE_SOURCE = readFileSync(
  resolve(fileURLToPath(import.meta.url), '../../../SettingsPage.tsx'),
  'utf8',
);
const SETTINGS_PAGE_CONSTANTS_SOURCE = readFileSync(
  resolve(fileURLToPath(import.meta.url), '../../../settingsPageConstants.ts'),
  'utf8',
);

describe('CurrencySection nav wiring (ac4)', () => {
  it('registers a Currency nav entry whose id matches the section element', () => {
    expect(SETTINGS_PAGE_CONSTANTS_SOURCE).toContain("{ id: 'currency', label: 'Currency', icon: Coins }");
    expect(SETTINGS_PAGE_SOURCE).toContain('<CurrencySection formData={formData} onSettingsChange={applySettings} />');
  });
});
