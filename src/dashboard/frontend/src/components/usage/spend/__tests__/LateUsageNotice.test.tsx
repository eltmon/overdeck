import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useDisplayCurrencyStore } from '../../../../lib/displayCurrency';
import { DoubleCountedNotice } from '../DoubleCountedNotice';
import { LateUsageNotice } from '../LateUsageNotice';

const ADDED = { usd: 12.5, from: '2026-11-02T12:00:00.000Z', to: '2026-12-01T12:00:00.000Z' };
const notice = () => screen.queryByTestId('usage-late-usage-notice');
const day = (time: string) => new Date(time).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe('LateUsageNotice', () => {
  it('says the days and the sum, and nothing when nothing was added', () => {
    render(<LateUsageNotice added={null} />);
    expect(notice()).toBeNull();
    cleanup();
    render(<LateUsageNotice added={{ ...ADDED, usd: 0 }} />);
    expect(notice()).toBeNull(); // only usage without a price
    cleanup();
    render(<LateUsageNotice added={ADDED} />);
    expect(notice()!.textContent).toContain(`Costs from ${day(ADDED.from)} to ${day(ADDED.to)} are higher by $12.50: tokens and advisor calls of subagents were missing.`);
    cleanup();
    render(<LateUsageNotice added={{ ...ADDED, to: ADDED.from }} />);
    expect(notice()!.textContent).toContain(`Costs of ${day(ADDED.from)} are higher`);
  });

  it('shows the sum in the currency of the page, as the notice about replies counted twice does', () => {
    const { display } = useDisplayCurrencyStore.getState();
    render(<><LateUsageNotice added={ADDED} /><DoubleCountedNotice corrected={ADDED} /></>);
    act(() => useDisplayCurrencyStore.setState({ display: { ...display, currency: 'EUR', usdRate: 2 } }));
    expect(notice()!.textContent).toMatch(/higher by [^:]*25[.,]00/);
    expect(notice()!.textContent).toContain('€');
    expect(screen.getByTestId('usage-double-counted-notice').textContent).toContain('€');
    act(() => useDisplayCurrencyStore.setState({ display }));
  });

  it('stays away in this browser once it is closed, until more is added', () => {
    render(<LateUsageNotice added={ADDED} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(notice()).toBeNull();
    cleanup();
    render(<LateUsageNotice added={ADDED} />);
    expect(notice()).toBeNull();
    cleanup();
    render(<LateUsageNotice added={{ ...ADDED, usd: 20 }} />);
    expect(notice()).not.toBeNull();
  });
});
