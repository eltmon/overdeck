import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { PaneTabMenu } from '../PaneTabMenu';

describe('PaneTabMenu scroll dismissal', () => {
  it('stays open when the menu or another element scrolls, and closes when the page scrolls', () => {
    const onClose = vi.fn();
    render(
      <PaneTabMenu
        position={{ top: 10, left: 10 }}
        onClose={onClose}
        onOpenInSplit={() => {}}
        onSplitDown={() => {}}
        onCloseAll={() => {}}
      />,
    );

    fireEvent.scroll(screen.getByRole('menu'));
    expect(onClose).not.toHaveBeenCalled();

    // PAN-7589: the tab strip or the chat scrolls itself.
    const elsewhere = document.body.appendChild(document.createElement('div'));
    fireEvent.scroll(elsewhere);
    expect(onClose).not.toHaveBeenCalled();
    elsewhere.remove();

    fireEvent.scroll(document);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
