/** PAN-6033 WI-3 — Show more reveals rows in place and toggles back. */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ShowMore } from '../ShowMore';

const rows = (n: number) => Array.from({ length: n }, (_, i) => <div key={i} data-testid="row">Row {i + 1}</div>);

describe('ShowMore', () => {
  it('shows the first rows, then all of them, then the first again', () => {
    render(<ShowMore rows={rows(5)} limit={2} />);
    expect(screen.getAllByTestId('row')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Show 3 more' }));
    expect(screen.getAllByTestId('row')).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(screen.getAllByTestId('row')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Show 3 more' })).toBeInTheDocument();
  });

  it('renders no button when the rows fit the limit', () => {
    render(<ShowMore rows={rows(2)} limit={2} />);
    expect(screen.getAllByTestId('row')).toHaveLength(2);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
