import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { PaneTabMenu } from '../PaneTabMenu';

function renderMenu(props: { onClose?: () => void; onOpenInWindow?: () => void } = {}) {
  return render(
    <PaneTabMenu
      position={{ top: 10, left: 10 }}
      onClose={props.onClose ?? (() => {})}
      onOpenInSplit={() => {}}
      onSplitDown={() => {}}
      onCloseAll={() => {}}
      onOpenInWindow={props.onOpenInWindow}
    />,
  );
}

describe('PaneTabMenu Open in new window (PAN-6387)', () => {
  it('shows Open in new window below Split down when the handler is given', () => {
    renderMenu({ onOpenInWindow: () => {} });
    const labels = screen.getAllByRole('menuitem').map((item) => item.textContent?.trim());
    expect(labels.slice(0, 3)).toEqual(['Split right', 'Split down', 'Open in new window']);
  });

  it('clicking it calls the handler and closes the menu', () => {
    const calls: string[] = [];
    const onOpenInWindow = vi.fn(() => calls.push('open'));
    const onClose = vi.fn(() => calls.push('close'));
    renderMenu({ onOpenInWindow, onClose });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in new window' }));
    expect(onOpenInWindow).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['open', 'close']);
  });

  it('hides the item with no handler', () => {
    renderMenu();
    expect(screen.queryByRole('menuitem', { name: 'Open in new window' })).toBeNull();
  });
});
