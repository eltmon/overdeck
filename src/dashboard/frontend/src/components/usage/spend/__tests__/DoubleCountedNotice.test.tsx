import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { DoubleCountedNotice } from '../DoubleCountedNotice';

const CORRECTED = { usd: 12.5, from: '2026-11-02T12:00:00.000Z', to: '2026-12-01T12:00:00.000Z' };
const notice = () => screen.queryByTestId('usage-double-counted-notice');
const day = (time: string) => new Date(time).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe('DoubleCountedNotice', () => {
  it('says the days and the sum, and nothing when nothing was taken out', () => {
    render(<DoubleCountedNotice corrected={null} />);
    expect(notice()).toBeNull();
    cleanup();
    render(<DoubleCountedNotice corrected={{ ...CORRECTED, usd: 0 }} />);
    expect(notice()).toBeNull(); // entries without a price
    cleanup();
    render(<DoubleCountedNotice corrected={CORRECTED} />);
    expect(notice()!.textContent).toContain(`Costs from ${day(CORRECTED.from)} to ${day(CORRECTED.to)} are lower by $12.50: replies had been counted twice.`);
    cleanup();
    render(<DoubleCountedNotice corrected={{ ...CORRECTED, to: CORRECTED.from }} />);
    expect(notice()!.textContent).toContain(`Costs of ${day(CORRECTED.from)} are lower`);
  });

  it('stays away in this browser once it is closed, until more is taken out', () => {
    render(<DoubleCountedNotice corrected={CORRECTED} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(notice()).toBeNull();
    cleanup();
    render(<DoubleCountedNotice corrected={CORRECTED} />);
    expect(notice()).toBeNull();
    cleanup();
    render(<DoubleCountedNotice corrected={{ ...CORRECTED, usd: 20 }} />);
    expect(notice()).not.toBeNull();
  });
});
