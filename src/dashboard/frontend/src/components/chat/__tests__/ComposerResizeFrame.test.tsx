/**
 * PAN-6670 WI-2: the composer resize frame — divider visibility, measured
 * limits, drag, keyboard steps, and reset. The test-setup ResizeObserver is
 * a no-op, so the measured max is Infinity in these tests.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerResizeFrame } from '../ComposerResizeFrame';
import { COMPOSER_HEIGHT_KEY } from '../composerHeight';

function stubEditorRect(height: number) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const isEditor = this.hasAttribute('data-composer-editor');
    return { height: isEditor ? height : 0, width: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {} };
  });
}

/** Replaces ResizeObserver with a stub whose callbacks the test fires by hand. */
function captureResizeObserver(): { fire: () => void } {
  const callbacks: ResizeObserverCallback[] = [];
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: ResizeObserverCallback) { callbacks.push(cb); }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  return { fire: () => act(() => { for (const cb of callbacks) cb([], {} as ResizeObserver); }) };
}

beforeEach(() => {
  localStorage.clear();
  stubEditorRect(100);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ComposerResizeFrame', () => {
  it('renders the divider and no set height when resizable with nothing stored', () => {
    render(
      <ComposerResizeFrame resizable>
        <div data-composer-editor="" />
      </ComposerResizeFrame>,
    );
    expect(screen.getByRole('separator', { name: 'Resize composer' })).toBeInTheDocument();
    expect(screen.getByTestId('composer-resize-frame')).not.toHaveAttribute('data-composer-height');
  });

  it('renders no divider and no set height when not resizable, even with a stored value', () => {
    localStorage.setItem(COMPOSER_HEIGHT_KEY, '300');
    render(
      <ComposerResizeFrame resizable={false}>
        <div data-composer-editor="" />
      </ComposerResizeFrame>,
    );
    expect(screen.queryByRole('separator')).not.toBeInTheDocument();
    expect(screen.getByTestId('composer-resize-frame')).not.toHaveAttribute('data-composer-height');
  });

  it('applies a stored height as the custom property and the data attribute', () => {
    localStorage.setItem(COMPOSER_HEIGHT_KEY, '300');
    render(
      <ComposerResizeFrame resizable>
        <div data-composer-editor="" />
      </ComposerResizeFrame>,
    );
    const frame = screen.getByTestId('composer-resize-frame');
    expect(frame).toHaveAttribute('data-composer-height', '');
    expect(frame.style.getPropertyValue('--composer-editor-height')).toBe('300px');
  });

  it('ArrowUp grows and ArrowDown shrinks by 16px, floored at the minimum', () => {
    render(
      <ComposerResizeFrame resizable>
        <div data-composer-editor="" />
      </ComposerResizeFrame>,
    );
    const divider = screen.getByTestId('composer-resize-divider');

    fireEvent.keyDown(divider, { key: 'ArrowUp' });
    expect(localStorage.getItem(COMPOSER_HEIGHT_KEY)).toBe('116');

    fireEvent.keyDown(divider, { key: 'ArrowDown' });
    expect(localStorage.getItem(COMPOSER_HEIGHT_KEY)).toBe('84');

    stubEditorRect(60);
    fireEvent.keyDown(divider, { key: 'ArrowDown' });
    expect(localStorage.getItem(COMPOSER_HEIGHT_KEY)).toBe('60');
  });

  it('drags preview without persisting, then commits on release', () => {
    render(
      <ComposerResizeFrame resizable>
        <div data-composer-editor="" />
      </ComposerResizeFrame>,
    );
    const divider = screen.getByTestId('composer-resize-divider');
    const frame = screen.getByTestId('composer-resize-frame');

    fireEvent.pointerDown(divider, { button: 0, clientY: 300, pointerId: 1 });
    fireEvent.pointerMove(divider, { clientY: 200, pointerId: 1 });
    expect(frame.style.getPropertyValue('--composer-editor-height')).toBe('200px');
    expect(localStorage.getItem(COMPOSER_HEIGHT_KEY)).toBeNull();

    fireEvent.pointerUp(divider, { clientY: 200, pointerId: 1 });
    expect(localStorage.getItem(COMPOSER_HEIGHT_KEY)).toBe('200');
  });

  it('a drag down past the minimum stops at the minimum instead of resetting to auto-size', () => {
    render(
      <ComposerResizeFrame resizable>
        <div data-composer-editor="" />
      </ComposerResizeFrame>,
    );
    const divider = screen.getByTestId('composer-resize-divider');

    fireEvent.pointerDown(divider, { button: 0, clientY: 300, pointerId: 1 });
    fireEvent.pointerMove(divider, { clientY: 800, pointerId: 1 });
    fireEvent.pointerUp(divider, { clientY: 800, pointerId: 1 });

    expect(localStorage.getItem(COMPOSER_HEIGHT_KEY)).toBe('60');
  });

  it('double-click removes the stored height and the data attribute', () => {
    localStorage.setItem(COMPOSER_HEIGHT_KEY, '300');
    render(
      <ComposerResizeFrame resizable>
        <div data-composer-editor="" />
      </ComposerResizeFrame>,
    );
    fireEvent.doubleClick(screen.getByTestId('composer-resize-divider'));
    expect(localStorage.getItem(COMPOSER_HEIGHT_KEY)).toBeNull();
    expect(screen.getByTestId('composer-resize-frame')).not.toHaveAttribute('data-composer-height');
  });

  it('takes its limit from the view around a message dock, which has no height of its own (PAN-8083)', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const height = this.hasAttribute('data-composer-editor') ? 100 : this.hasAttribute('data-view') ? 1000 : 0;
      return { height, width: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {} };
    });
    const { fire } = captureResizeObserver();
    render(
      <div data-view="">
        <div data-message-dock="">
          <ComposerResizeFrame resizable>
            <div data-composer-editor="" />
          </ComposerResizeFrame>
        </div>
      </div>,
    );

    fire();

    // 70 % of the view, less the frame's own parts around the editor (here -100).
    expect(screen.getByTestId('composer-resize-divider')).toHaveAttribute('aria-valuemax', '800');
  });

  it('limits the message box by the shell when the issue is higher than it', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const height = this.hasAttribute('data-view') ? 3_000 : this.hasAttribute('data-message-dock') ? 180 : this.hasAttribute('data-composer-editor') ? 100 : 0;
      return { height } as DOMRect;
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-issue-scroller') ? 900 : 0;
    });
    const { fire } = captureResizeObserver();
    render(
      <div data-issue-scroller="">
        <div data-view="">
          <div data-message-dock="">
            <ComposerResizeFrame resizable>
              <div data-composer-editor="" />
            </ComposerResizeFrame>
          </div>
        </div>
      </div>,
    );

    fire();

    // 70 % of the 900 px, less the 80 px of the message box around the editor.
    expect(screen.getByTestId('composer-resize-divider')).toHaveAttribute('aria-valuemax', '550');
  });

  it('sets the restored marker only after the first measurement', () => {
    localStorage.setItem(COMPOSER_HEIGHT_KEY, '300');
    const { fire } = captureResizeObserver();
    render(
      <ComposerResizeFrame resizable>
        <div data-composer-editor="" />
      </ComposerResizeFrame>,
    );
    expect(screen.getByTestId('composer-resize-frame')).not.toHaveAttribute('data-composer-height-restored');
    expect(screen.getByTestId('composer-resize-divider')).not.toHaveAttribute('aria-valuemax');

    fire();

    expect(screen.getByTestId('composer-resize-frame')).toHaveAttribute('data-composer-height-restored', '');
  });

  it('sets the restored marker after measurement with nothing stored', () => {
    const { fire } = captureResizeObserver();
    render(
      <ComposerResizeFrame resizable>
        <div data-composer-editor="" />
      </ComposerResizeFrame>,
    );

    fire();

    const frame = screen.getByTestId('composer-resize-frame');
    expect(frame).toHaveAttribute('data-composer-height-restored', '');
    expect(frame).not.toHaveAttribute('data-composer-height');
  });

  it('never sets the restored marker when not resizable', () => {
    localStorage.setItem(COMPOSER_HEIGHT_KEY, '300');
    const { fire } = captureResizeObserver();
    render(
      <ComposerResizeFrame resizable={false}>
        <div data-composer-editor="" />
      </ComposerResizeFrame>,
    );

    fire();

    expect(screen.getByTestId('composer-resize-frame')).not.toHaveAttribute('data-composer-height-restored');
  });
});
