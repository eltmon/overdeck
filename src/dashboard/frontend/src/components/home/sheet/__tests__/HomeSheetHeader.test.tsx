/**
 * PAN-6143 (WI-11, FR-20) — the Home sheet heading links to the Loop page.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useHomeColumns } from '../../../../lib/homeColumns';
import { HomeColumnsButton, HomeSheetHeader } from '../HomeSheetHeader';

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('HomeSheetHeader', () => {
  it('has the heading, and no choice of a mode', () => {
    render(<HomeSheetHeader />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('How can I help you?');
    expect(screen.queryByRole('button', { name: /^(Simple|Advanced)$/ })).toBeNull();
  });

  it('the button for agents and cost says what a press does, and whether they show (PAN-8034)', () => {
    render(<HomeSheetHeader tools={<HomeColumnsButton />} />);
    const button = screen.getByRole('button', { name: 'Show agents and cost' });
    expect(button).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(button);
    expect(screen.getByRole('button', { name: 'Hide agents and cost' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(button);
    expect(useHomeColumns.getState().shown).toBe(false);
  });

  it('opens /loop and dispatches popstate from Open the loop', () => {
    const onPopState = vi.fn();
    window.addEventListener('popstate', onPopState);
    render(<HomeSheetHeader />);

    fireEvent.click(screen.getByTestId('home-open-loop'));

    expect(window.location.pathname).toBe('/loop');
    expect(onPopState).toHaveBeenCalledTimes(1);
    window.removeEventListener('popstate', onPopState);
  });
});
