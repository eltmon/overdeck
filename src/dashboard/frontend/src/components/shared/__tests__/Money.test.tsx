/**
 * PAN-6010 WI-8: <Money> renders through the display-currency store and
 * shows the full (non-compact) value on hover, including the USD value
 * when the display is converted (FR-12).
 */
import type { DisplayCurrencyResponse } from '@overdeck/contracts';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { useDisplayCurrencyStore } from '../../../lib/displayCurrency';
import { Money } from '../Money';

const USD_DISPLAY = { currency: 'USD', usdRate: 1, locale: 'en-US', requestedCurrency: 'USD', fallbackReason: null, rateDate: null } as const;

const EUR_RESPONSE: DisplayCurrencyResponse = {
  currency: 'EUR', usdRate: 0.92362, locale: 'de-DE', requestedCurrency: 'EUR', fallbackReason: null, rateDate: '2026-12-03',
  configuredLocale: 'de-DE', localeInvalid: false, fetchedAt: '2026-12-03T06:00:00.000Z',
};

beforeEach(() => {
  useDisplayCurrencyStore.setState({ display: USD_DISPLAY, response: null });
});

describe('Money (ac3)', () => {
  it('renders the compact text with the full value as its title, for USD', () => {
    render(<Money usd={1265287.43} mode="compact" />);
    expect(screen.getByText('$1.27M')).toHaveAttribute('title', '$1,265,287');
  });

  it("includes the USD value in the title when the display is converted", () => {
    useDisplayCurrencyStore.getState().setResponse(EUR_RESPONSE);
    render(<Money usd={1265287.43} mode="compact" />);
    const el = screen.getByTitle(/\$1,265,287/);
    expect(el.getAttribute('title')).toContain('$1,265,287');
  });

  it('renders the empty placeholder and a suffix', () => {
    render(<Money usd={null} empty="n/a" suffix="/mo" />);
    expect(screen.getByText('n/a/mo')).toBeInTheDocument();
  });
});
