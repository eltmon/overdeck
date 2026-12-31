import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RowCloseButton } from './RowCloseButton';

let scrollHeaderCloseOut: () => void;

class Observer {
  constructor(callback: IntersectionObserverCallback) {
    scrollHeaderCloseOut = () => act(() => {
      callback([{ isIntersecting: false, boundingClientRect: { top: -40 } } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    });
  }

  observe() {}

  disconnect() {}
}

describe('RowCloseButton (PAN-8234)', () => {
  beforeEach(() => vi.stubGlobal('IntersectionObserver', Observer));
  afterEach(() => vi.unstubAllGlobals());

  it('takes the place of the header ✕ only while that one is out of sight', () => {
    const onClose = vi.fn();
    render(
      <div data-issue-scroller="">
        <button type="button" aria-label="Close issue drawer" data-drawer-close="" />
        <RowCloseButton onClose={onClose} />
      </div>,
    );
    expect(screen.getAllByRole('button', { name: 'Close issue drawer' })).toHaveLength(1);

    scrollHeaderCloseOut();
    const [, inRow] = screen.getAllByRole('button', { name: 'Close issue drawer' });
    fireEvent.click(inRow!);

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
