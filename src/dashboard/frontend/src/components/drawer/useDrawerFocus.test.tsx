/** PAN-8431 (WI-2) — the issue window takes the focus, keeps it and gives it back. */
import { useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useDrawerFocus } from './useDrawerFocus';

function Window({ issueId, children }: { issueId: string; children?: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const onKeyDown = useDrawerFocus(ref, issueId);
  return (
    <div>
      <aside ref={ref} role="dialog" aria-label="Issue" onKeyDown={onKeyDown}>
        <div key={issueId}>
          <button type="button">First</button>
          <button type="button">Middle</button>
          <button type="button">Last</button>
          {children}
        </div>
      </aside>
    </div>
  );
}

function Page({ issueId, link = true, children }: { issueId: string | null; link?: boolean; children?: ReactNode }) {
  return (
    <div>
      {link ? <a href="/issues/PAN-1">Title</a> : null}
      <button type="button">Behind</button>
      <div role="menu"><button type="button" role="menuitem">Item</button></div>
      {issueId ? <Window issueId={issueId}>{children}</Window> : null}
    </div>
  );
}

const panel = () => screen.getByRole('dialog', { name: 'Issue' });
const button = (name: string) => screen.getByRole('button', { name });

afterEach(cleanup);

describe('useDrawerFocus', () => {
  it('takes the focus when it opens and gives it back to the opener without scrolling', () => {
    const { rerender } = render(<Page issueId={null} />);
    const title = screen.getByRole('link');
    title.focus();
    rerender(<Page issueId="PAN-1" />);
    expect(panel()).toHaveFocus();
    const focus = vi.spyOn(title, 'focus');
    button('Middle').focus();
    rerender(<Page issueId={null} />);
    expect(title).toHaveFocus();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('can have the focus only until it loses it or the mouse is pressed in it', () => {
    render(<Page issueId="PAN-1" />);
    expect(panel()).toHaveFocus();
    button('First').focus();
    expect(panel()).not.toHaveAttribute('tabindex');
    button('Behind').focus();
    expect(panel()).toHaveFocus();
    fireEvent.mouseDown(panel());
    expect(panel()).not.toHaveAttribute('tabindex');
  });

  it('leaves the focus to the page when the opener is gone', () => {
    const { rerender } = render(<Page issueId={null} />);
    screen.getByRole('link').focus();
    rerender(<Page issueId="PAN-1" />);
    rerender(<Page issueId="PAN-1" link={false} />);
    rerender(<Page issueId={null} link={false} />);
    expect(document.body).toHaveFocus();
  });

  it('does not take the focus from an element that got it outside while it closes', () => {
    const { rerender } = render(<Page issueId={null} />);
    screen.getByRole('link').focus();
    rerender(<Page issueId="PAN-1" />);
    screen.getByRole('menuitem').focus();
    rerender(<Page issueId={null} />);
    expect(screen.getByRole('menuitem')).toHaveFocus();
  });

  it('keeps the focus and the opener when another issue replaces this one', () => {
    const { rerender } = render(<Page issueId={null} />);
    screen.getByRole('link').focus();
    rerender(<Page issueId="PAN-1" />);
    button('Middle').focus();
    rerender(<Page issueId="PAN-2" />);
    expect(panel()).toHaveFocus();
    rerender(<Page issueId={null} />);
    expect(screen.getByRole('link')).toHaveFocus();
  });

  it('Tab goes round inside, and starts at an end from the window itself', async () => {
    const user = userEvent.setup();
    render(<Page issueId="PAN-1" />);
    await user.tab();
    expect(button('First')).toHaveFocus();
    await user.tab({ shift: true });
    expect(button('Last')).toHaveFocus();
    await user.tab();
    expect(button('First')).toHaveFocus();
    await user.tab();
    expect(button('Middle')).toHaveFocus();
  });

  it('leaves a Tab that a field inside or a menu above has used', () => {
    render(
      <Page issueId="PAN-1">
        <textarea aria-label="Editor" onKeyDown={(event) => event.preventDefault()} />
        {createPortal(<button type="button">In a menu</button>, document.body)}
      </Page>,
    );
    for (const element of [screen.getByLabelText('Editor'), button('In a menu')]) {
      element.focus();
      fireEvent.keyDown(element, { key: 'Tab' });
      expect(element).toHaveFocus();
    }
  });

  it('takes the focus back from the page behind, and leaves it in a menu, outside the page and on <body>', () => {
    render(<><Page issueId="PAN-1" /><button type="button">Toast</button></>);
    button('Behind').focus();
    expect(panel()).toHaveFocus();
    screen.getByRole('menuitem').focus();
    expect(screen.getByRole('menuitem')).toHaveFocus();
    button('Toast').focus();
    expect(button('Toast')).toHaveFocus();
    button('Middle').focus();
    button('Middle').blur();
    expect(document.body).toHaveFocus();
  });

  it('gives a focus that came late to the page back to it, when nothing opened the window', () => {
    const { rerender } = render(<Page issueId="PAN-1" />);
    button('Behind').focus();
    expect(panel()).toHaveFocus();
    rerender(<Page issueId={null} />);
    expect(button('Behind')).toHaveFocus();
  });
});
