import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import MetricStrip from './MetricStrip';

let notify: () => void = () => {};

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { notify = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => vi.unstubAllGlobals());

it('is a named Tab stop only while the row is wider than its box (PAN-8431)', () => {
  const { container } = render(
    <MetricStrip columns={2} tiles={[
      { eyebrow: 'Open', value: '4', icon: null, signal: 'info' },
      { eyebrow: 'Merged', value: '9', icon: null, signal: 'success' },
    ]} />,
  );
  const strip = container.querySelector<HTMLElement>('[data-component="metric-strip"]')!;
  let room = 800;
  Object.defineProperty(strip, 'scrollWidth', { get: () => 600 });
  Object.defineProperty(strip, 'clientWidth', { get: () => room });

  act(() => notify());
  expect(screen.queryByRole('group')).toBeNull();
  expect(strip).not.toHaveAttribute('tabindex');

  room = 300;
  act(() => notify());
  expect(screen.getByRole('group', { name: 'Key numbers' })).toBe(strip);
  expect(strip.tabIndex).toBe(0);

  room = 800;
  act(() => notify());
  expect(screen.queryByRole('group')).toBeNull();
});
