import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RowCloseButton } from './RowCloseButton';

const NAME = { name: 'Close issue drawer' };
const observers = new Map<Element, (entry: object) => void>();

class Observer {
  constructor(private readonly callback: (entries: object[]) => void) {}

  observe(target: Element) {
    observers.set(target, (entry) => act(() => this.callback([entry])));
  }

  disconnect() {}
}

function Drawer({ onClose }: { onClose: () => void }) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  return (
    <div data-issue-scroller="">
      <div ref={setSlot} data-testid="gap" />
      <button type="button" aria-label="Close issue drawer" data-drawer-close="" />
      <div data-testid="row"><RowCloseButton onClose={onClose} gapSlot={slot} /></div>
    </div>
  );
}

const headerInSight = (inSight: boolean) => observers.get(document.querySelector('[data-drawer-close]')!)!({ isIntersecting: inSight, boundingClientRect: { top: inSight ? 10 : -40 } });
const rowInSight = (ratio: number) => observers.get(screen.getByTestId('row').firstElementChild!)!({ intersectionRatio: ratio });

describe('RowCloseButton (PAN-8234, PAN-8265)', () => {
  beforeEach(() => {
    observers.clear();
    vi.stubGlobal('IntersectionObserver', Observer);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('is not there while the ✕ of the header is in sight', () => {
    render(<Drawer onClose={vi.fn()} />);
    rowInSight(1);
    headerInSight(true);
    expect(screen.getAllByRole('button', NAME)).toHaveLength(1);
  });

  it.each([
    ['at the top of the drawer while the row is out of sight', 0.5, 'gap'],
    ['in the row once its place is in sight', 0.9, 'row'],
  ])('stands %s, and closes', (_, ratio, place) => {
    const onClose = vi.fn();
    render(<Drawer onClose={onClose} />);
    headerInSight(false);
    rowInSight(ratio);

    const buttons = screen.getAllByRole('button', NAME).filter((button) => !button.hasAttribute('data-drawer-close'));
    expect(buttons).toHaveLength(1);
    expect(screen.getByTestId(place)).toContainElement(buttons[0]!);
    fireEvent.click(buttons[0]!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
