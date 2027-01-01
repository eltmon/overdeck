import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { BulkActionBar } from './BulkActionBar';

it('takes no focus while nothing is selected and it is invisible (PAN-8431)', () => {
  const bar = (count: number) => <BulkActionBar count={count} onCloseOut={vi.fn()} onCancel={vi.fn()} />;
  const { container, rerender } = render(bar(0));
  expect(container.firstElementChild).toHaveAttribute('inert');

  rerender(bar(2));
  expect(container.firstElementChild).not.toHaveAttribute('inert');
  expect(screen.getByRole('button', { name: 'Close Out' })).toBeInTheDocument();
});
