import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { MobileSheet } from '../browser/MobileSheet';

// PAN-6051: the phone browser's bottom sheet.

describe('MobileSheet', () => {
  it('closes on a press that starts on the scrim, but not on a stray click that ends a long press', () => {
    const onClose = vi.fn();
    const { container } = render(
      <MobileSheet title="Page" onClose={onClose}>
        <p>body</p>
      </MobileSheet>,
    );
    const scrim = container.querySelector('[aria-hidden="true"]')!;
    fireEvent.click(scrim);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(scrim);
    fireEvent.click(scrim);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
