/**
 * PAN-6670 WI-2: the composer resize frame — divider visibility, measured
 * limits, drag, keyboard steps, and reset. The test-setup ResizeObserver is
 * a no-op, so the measured max is Infinity in these tests.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerResizeFrame } from '../ComposerResizeFrame';
import { COMPOSER_HEIGHT_KEY } from '../composerHeight';

function stubEditorRect(height: number) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const isEditor = this.hasAttribute('data-composer-editor');
    return { height: isEditor ? height : 0, width: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {} };
  });
}

beforeEach(() => {
  localStorage.clear();
  stubEditorRect(100);
});

afterEach(() => {
  vi.restoreAllMocks();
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
});
