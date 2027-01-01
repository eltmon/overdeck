/**
 * PAN-8332 — the bar takes steps while it is too full. happy-dom lays nothing out,
 * so the boxes are stubbed: each step taken makes the signs 40 px narrower.
 */
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BAR_STEPS, useBarFit, useBarOut } from './barFit';

/** The bar is 800 px wide; the signs end `over` px beyond what its padding allows, before any step. */
let over = 0;
const measured = vi.fn();

function Bar() {
  return (
    <div ref={useBarFit()} data-testid="bar">
      <div role="menu"><span data-testid="menu-text">0 s ago</span></div>
      <div data-testid="signs"><span data-testid="count">1</span></div>
    </div>
  );
}

const stepsTaken = () => screen.getByTestId('bar').getAttribute('data-out')?.split(' ') ?? [];
/** A MutationObserver reports after the change, not during it. */
const observed = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
const change = async (testId: string, text: string) => {
  screen.getByTestId(testId).textContent = text;
  await observed();
};

describe('useBarFit (PAN-8332)', () => {
  beforeEach(() => {
    over = 0;
    measured.mockClear();
    useBarOut.setState({ quiet: false, feed: false, chips: false });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function box(this: HTMLElement) {
      const id = this.getAttribute('data-testid');
      if (id === 'bar') {
        measured();
        return { width: 800, right: 800 } as DOMRect;
      }
      const steps = this.parentElement?.getAttribute('data-out')?.split(' ').length ?? 0;
      return { width: 100, right: 788 + over - 40 * steps } as DOMRect;
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it('takes no step when the bar fits', () => {
    render(<Bar />);
    expect(screen.getByTestId('bar')).not.toHaveAttribute('data-out');
    expect(useBarOut.getState()).toEqual({ quiet: false, feed: false, chips: false });
  });

  it('takes the steps in order and stops when it fits', () => {
    over = 150;
    render(<Bar />);
    expect(stepsTaken()).toEqual(['chip-words', 'rate', 'padding', 'quiet']);
    expect(useBarOut.getState()).toEqual({ quiet: true, feed: false, chips: false });
  });

  it('stops at the last step when nothing is enough', () => {
    over = 1000;
    render(<Bar />);
    expect(stepsTaken()).toEqual([...BAR_STEPS]);
    expect(useBarOut.getState()).toEqual({ quiet: true, feed: true, chips: true });
  });

  it('gives the steps back when a sign goes', async () => {
    over = 230;
    render(<Bar />);
    expect(useBarOut.getState()).toEqual({ quiet: true, feed: true, chips: true });

    over = 0;
    await change('count', '0');

    expect(screen.getByTestId('bar')).not.toHaveAttribute('data-out');
    expect(useBarOut.getState()).toEqual({ quiet: false, feed: false, chips: false });
  });

  it('does not measure for a change inside an open menu', async () => {
    render(<Bar />);
    await observed();
    measured.mockClear();

    await change('menu-text', '1 s ago');
    expect(measured).not.toHaveBeenCalled();

    await change('count', '2');
    expect(measured).toHaveBeenCalled();
  });
});
