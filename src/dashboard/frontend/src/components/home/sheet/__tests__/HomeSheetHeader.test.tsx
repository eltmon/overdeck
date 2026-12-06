/**
 * PAN-6143 (WI-11, FR-20) — the Home sheet heading links to the Loop page.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { HomeSheetHeader } from '../HomeSheetHeader';

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('HomeSheetHeader', () => {
  it('keeps the heading and the Simple | Advanced toggle', () => {
    render(<HomeSheetHeader />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('How can I help you?');
    expect(screen.getByRole('button', { name: 'Simple' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Advanced' })).toBeTruthy();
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
