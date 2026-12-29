/** PAN-7928 WI-2: the table that says what the six status colors mean. */
import type { DisplayCurrencyResponse } from '@overdeck/contracts';
import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useDisplayCurrencyStore } from '../../../lib/displayCurrency';
import { StatusColorTable } from '../StatusColorTable';

const before = useDisplayCurrencyStore.getState();

afterEach(() => {
  useDisplayCurrencyStore.setState({ display: before.display, response: before.response });
});

const EUR_RESPONSE: DisplayCurrencyResponse = {
  currency: 'EUR', usdRate: 0.92362, locale: 'de-DE', requestedCurrency: 'EUR', fallbackReason: null, rateDate: '2026-12-03',
  configuredLocale: 'de-DE', localeInvalid: false, fetchedAt: '2026-12-03T06:00:00.000Z',
};

function bodyRows() {
  return within(screen.getByRole('table', { name: 'Status colors' })).getAllByRole('row').slice(1);
}

describe('StatusColorTable', () => {
  it('has the three columns and six colors in order, each with its meaning', () => {
    render(<StatusColorTable label="Status colors" />);
    expect(screen.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['Color', 'Example', 'Meaning']);
    expect(bodyRows().map((row) => [within(row).getByRole('rowheader').textContent, row.lastElementChild!.textContent])).toEqual([
      ['Amber', 'Somebody needs to act: answer, approve or decide.'],
      ['Blue', 'A machine is working.'],
      ['Green', 'Done.'],
      ['Red', 'Broken or stuck.'],
      ['Purple', 'A special step: planning, review or shipping.'],
      ['Cyan', 'Money: what something cost.'],
    ]);
  });

  it('samples five colors with the dashboard badges and money with a cost pill in the display currency', () => {
    useDisplayCurrencyStore.getState().setResponse(EUR_RESPONSE);
    render(<StatusColorTable label="Status colors" />);
    const rows = bodyRows();
    expect(rows.slice(0, 5).map((row) => row.querySelector('[data-component="verb-badge"]')!.getAttribute('data-variant'))).toEqual([
      'INPUT', 'WORK RUNNING', 'MERGED', 'STUCK · Nh', 'PLANNING',
    ]);
    expect(within(rows[3]!).getByText('STUCK · 2h')).toBeInTheDocument();
    const amount = within(rows[5]!).getByTitle(/\$1\.24/);
    expect(amount.textContent).toContain('€');
    expect(amount.parentElement).toHaveClass('badge-bg-signal-cost', 'text-signal-cost-foreground');
  });
});
