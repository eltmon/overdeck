/** The heading of Home (PAN-6033). */
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useHomeColumns } from '../../../../lib/homeColumns';
import { HomeColumnsButton, HomeSheetHeader } from '../HomeSheetHeader';

describe('HomeSheetHeader', () => {
  it('has the heading, and no choice of a mode', () => {
    render(<HomeSheetHeader />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('How can I help you?');
    expect(screen.queryByRole('button', { name: /^(Simple|Advanced)$/ })).toBeNull();
    // Loop ended (PAN-8037), and Home is the place for its questions.
    expect(screen.queryByText('Open the loop')).toBeNull();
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
});
