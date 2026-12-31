/** PAN-8072: the title of a row is a link only when a click on it opens the issue. */
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RowTitle } from '../RowTitle';

afterEach(cleanup);

describe('RowTitle', () => {
  it('is a link to the issue; a plain click runs onOpen, Ctrl stays with the browser', () => {
    const onOpen = vi.fn();
    render(<RowTitle issueId="PAN-1" onOpen={onOpen} className="text-sm">Wire up analytics</RowTitle>);
    const link = screen.getByRole('link', { name: 'Wire up analytics' });
    expect(link).toHaveAttribute('href', '/issues/PAN-1');

    const ctrl = createEvent.click(link, { ctrlKey: true });
    fireEvent(link, ctrl);
    expect(ctrl.defaultPrevented).toBe(false);
    expect(onOpen).not.toHaveBeenCalled();

    fireEvent.click(link);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('is a button without an issue, and plain text without onOpen', () => {
    const onOpen = vi.fn();
    const { rerender } = render(<RowTitle issueId={null} onOpen={onOpen} className="text-sm">Fort 3D</RowTitle>);
    expect(screen.queryByRole('link')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Fort 3D' }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    rerender(<RowTitle issueId="PAN-1" className="text-sm">Fort 3D</RowTitle>);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('Fort 3D')).toBeInTheDocument();
  });
});
