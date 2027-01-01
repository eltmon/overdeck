import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { render, screen, fireEvent, createEvent } from '@testing-library/react';

import { useTypeToFocus } from '../useTypeToFocus';

const NATIVE_INPUT_VALUE_SETTER = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;

// PAN-6032 (D-11): the hook takes a callback. The default harness callback
// focuses the input and inserts the character, as HomeComposer's does.
let onType: Mock<(char: string) => boolean>;

function Harness({ handled = true }: { handled?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  useTypeToFocus((char) => {
    onType(char);
    if (!handled) return false;
    const input = ref.current;
    if (!input) return false;
    input.focus();
    NATIVE_INPUT_VALUE_SETTER.call(input, input.value + char);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  });
  return (
    <div>
      <input ref={ref} data-testid="target" />
      <textarea data-testid="other-input" />
    </div>
  );
}

describe('useTypeToFocus', () => {
  beforeEach(() => {
    onType = vi.fn<(char: string) => boolean>();
  });

  it('a printable key on body focuses the input and the character lands in it', () => {
    render(<Harness />);
    document.body.focus();
    const event = createEvent.keyDown(document, { key: 'h' });
    fireEvent(document, event);
    expect(onType).toHaveBeenCalledWith('h');
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(screen.getByTestId('target'));
    expect(screen.getByTestId('target')).toHaveValue('h');
  });

  it('a letter does nothing while single-key shortcuts are off (PAN-8431)', () => {
    localStorage.setItem('overdeck.ui.preferences', JSON.stringify({ singleKeyShortcuts: false }));
    render(<Harness />);
    document.body.focus();
    const event = createEvent.keyDown(document, { key: 'h' });
    fireEvent(document, event);
    localStorage.removeItem('overdeck.ui.preferences');
    expect(onType).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it('Ctrl+K does not', () => {
    render(<Harness />);
    document.body.focus();
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(onType).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(screen.getByTestId('target'));
  });

  it('a key while a textarea has focus does not', () => {
    render(<Harness />);
    screen.getByTestId('other-input').focus();
    fireEvent.keyDown(document, { key: 'h' });
    expect(onType).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByTestId('other-input'));
  });

  it('leaves the letters to a selected row of Home, and the rest of a held key to nobody (PAN-8037)', () => {
    render(<><Harness /><div data-testid="row" data-selected="" tabIndex={-1} /></>);
    fireEvent.keyDown(document, { key: 'a', repeat: true });
    screen.getByTestId('row').focus();
    fireEvent.keyDown(document, { key: 's' });
    expect(onType).not.toHaveBeenCalled();
    expect(screen.getByTestId('row')).toHaveFocus();
  });

  it('a callback that returns false leaves the event unprevented', () => {
    render(<Harness handled={false} />);
    document.body.focus();
    const event = createEvent.keyDown(document, { key: 'h' });
    fireEvent(document, event);
    expect(onType).toHaveBeenCalledWith('h');
    expect(event.defaultPrevented).toBe(false);
  });

  it('a key while a dialog is open does not', () => {
    const { container } = render(
      <div>
        <Harness />
        <div role="dialog">modal</div>
      </div>,
    );
    document.body.focus();
    fireEvent.keyDown(document, { key: 'h' });
    expect(onType).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(container.querySelector('[data-testid="target"]'));
  });

  describe('a bubble-phase global shortcut that would otherwise claim the key first', () => {
    let bubbleListener: (e: KeyboardEvent) => void;

    afterEach(() => {
      document.removeEventListener('keydown', bubbleListener);
    });

    function installCompetingBubbleListener() {
      // Mirrors App.tsx's global 'g' lens-chord / '/' search handler: a
      // bubble-phase document listener that preventDefault()s on any
      // non-input target. Registered BEFORE the hook mounts (and the event is
      // dispatched on a descendant of document, so real capture/bubble
      // propagation applies) to prove capture-phase precedence does not
      // depend on listener registration order.
      bubbleListener = (e: KeyboardEvent) => {
        const target = e.target as HTMLElement;
        const inInput = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA';
        if (!inInput) e.preventDefault();
      };
      document.addEventListener('keydown', bubbleListener);
    }

    it('a leading "g" still lands in the composer', () => {
      installCompetingBubbleListener();
      render(<Harness />);
      document.body.focus();
      fireEvent.keyDown(document.body, { key: 'g' });
      expect(document.activeElement).toBe(screen.getByTestId('target'));
      expect(screen.getByTestId('target')).toHaveValue('g');
    });

    it('a leading "/" still lands in the composer', () => {
      installCompetingBubbleListener();
      render(<Harness />);
      document.body.focus();
      fireEvent.keyDown(document.body, { key: '/' });
      expect(screen.getByTestId('target')).toHaveValue('/');
    });
  });
});
