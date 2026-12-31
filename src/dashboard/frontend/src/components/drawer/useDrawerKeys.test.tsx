/** PAN-8037 (WI-3) — the issue drawer with the keyboard. */
import { useRef, useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installShortcutListener, resetShortcutsForTests } from '../../lib/shortcuts/registry';
import { useDrawerKeys } from './useDrawerKeys';

const pressed = vi.fn<(what: string) => void>();

function Question({ id, choices = false }: { id: string; choices?: boolean }) {
  const [answered, setAnswered] = useState(false);
  const [picked, setPicked] = useState(false);
  const answer = (how: string) => () => { pressed(`${how} ${id}`); setAnswered(true); };
  return (
    <div data-key-block="" data-testid={id} data-answered={answered ? '' : undefined}>
      {choices
        ? <button type="button" data-key="choice" disabled={answered} onClick={answer('choice')}>{`Choice ${id}`}</button>
        : <button type="button" data-key="pick" disabled={answered} onClick={() => { pressed(`pick ${id}`); setPicked(true); }}>{`Pick ${id}`}</button>}
      <button type="button" data-key="approve" disabled={answered} onClick={answer('approve')}>Approve</button>
      <input aria-label={`Reply ${id}`} data-key="reply" disabled={answered} />
      <button type="button" data-key="send" disabled={answered || !picked} onClick={answer('send')}>Send</button>
    </div>
  );
}

function Drawer({ issueId, above, choices }: { issueId: string | null; above?: string; choices?: boolean }) {
  const ref = useRef<HTMLElement>(null);
  useDrawerKeys(ref, issueId);
  return (
    <>
      <a href="/issues/PAN-1" onClick={(event) => { event.preventDefault(); pressed('open PAN-1'); }}>Title under the drawer</a>
      <button type="button" onClick={() => pressed('under the drawer')}>Button under the drawer</button>
      <input aria-label="Message box of Home" />
      {issueId ? (
        <aside ref={ref} role="dialog" aria-modal="true">
          <button type="button" onClick={() => pressed('menu')}>More</button>
          <section data-testid="issue-top-band">
            <button type="button" data-key="start" onClick={() => pressed('start')}>Start work</button>
            <Question id="one" choices={choices} />
            <Question id="two" />
          </section>
          <div role="menu"><button type="button" role="menuitem">Item</button></div>
        </aside>
      ) : null}
      {above ? <div role={above} aria-modal="true">Really?</div> : null}
    </>
  );
}

const press = (key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });
const said = () => pressed.mock.calls.flat();

beforeEach(() => { installShortcutListener(); });
afterEach(() => {
  cleanup();
  resetShortcutsForTests();
  vi.clearAllMocks();
});

describe('useDrawerKeys', () => {
  it('answers from the title that opened it, and Enter does not open that title again', () => {
    render(<Drawer issueId="PAN-1" />);
    screen.getByRole('link').focus();
    press('1');
    expect(screen.getByTestId('one')).toHaveFocus();
    press('Enter');
    press('Enter', { repeat: true });
    expect(said()).toEqual(['pick one', 'send one']);
  });

  it('goes on to the next question after an answer, and acts on the one with the focus', () => {
    render(<Drawer issueId="PAN-1" />);
    press('a');
    press('a', { repeat: true });
    press('a');
    expect(said()).toEqual(['approve one', 'approve two']);
    cleanup();
    pressed.mockClear();
    render(<Drawer issueId="PAN-1" />);
    screen.getByLabelText('Reply two').focus();
    screen.getByTestId('two').querySelector('button')!.focus();
    press('a');
    expect(said()).toEqual(['approve two']);
  });

  it('R goes to the field, S starts, and a digit only goes to a choice that sends at a press', () => {
    render(<Drawer issueId="PAN-1" choices />);
    press('r');
    expect(screen.getByLabelText('Reply one')).toHaveFocus();
    screen.getByLabelText('Reply one').blur();
    press('1');
    expect(screen.getByRole('button', { name: 'Choice one' })).toHaveFocus();
    expect(pressed).not.toHaveBeenCalled();
    // The browser presses the focused choice itself.
    expect(press('Enter')).toBe(true);
    press('s');
    expect(said()).toEqual(['start']);
  });

  it('Enter only sends: not a button under the drawer, and no key for the arrows', () => {
    render(<Drawer issueId="PAN-1" />);
    screen.getByRole('button', { name: 'Button under the drawer' }).focus();
    expect(press('Enter')).toBe(false);
    screen.getByRole('button', { name: 'More' }).focus();
    expect(press('Enter')).toBe(true);
    for (const key of ['ArrowDown', 'ArrowUp', 'j', 'k']) expect(press(key)).toBe(true);
    expect(pressed).not.toHaveBeenCalled();
  });

  it.each(['dialog', 'alertdialog'])('is off under an open %s', (above) => {
    render(<Drawer issueId="PAN-1" above={above} />);
    for (const key of ['a', 's', '1', 'Enter']) expect(press(key)).toBe(true);
    expect(pressed).not.toHaveBeenCalled();
  });

  it('is off while the focus is in a menu', () => {
    render(<Drawer issueId="PAN-1" />);
    screen.getByRole('menuitem').focus();
    for (const key of ['a', 's']) expect(press(key)).toBe(true);
    expect(pressed).not.toHaveBeenCalled();
  });

  it('takes the focus out of a text field under it when it opens, and gives the keys back when it closes', () => {
    const { rerender } = render(<Drawer issueId={null} />);
    const box = screen.getByLabelText('Message box of Home');
    box.focus();
    rerender(<Drawer issueId="PAN-1" />);
    expect(box).not.toHaveFocus();
    rerender(<Drawer issueId={null} />);
    expect(press('a')).toBe(true);
    expect(pressed).not.toHaveBeenCalled();
  });
});
