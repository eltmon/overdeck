/** PAN-6033 WI-3 — the status line leaves out zero counts and scrolls without navigating. */
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StatusLine } from '../StatusLine';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('StatusLine', () => {
  it('leaves out zero counts except need you', () => {
    render(
      <StatusLine
        items={[
          { id: 'needs-you', count: 0, label: 'need you', tone: 'needs-you' },
          { id: 'working', count: 0, label: 'being worked on', tone: 'live' },
          { id: 'ready', count: 2, label: 'ready to merge' },
        ]}
      />,
    );
    expect(screen.getByTestId('home-status-needs-you')).toHaveTextContent('0need you');
    expect(screen.queryByTestId('home-status-working')).not.toBeInTheDocument();
    expect(screen.getByTestId('home-status-ready')).toHaveTextContent('2ready to merge');
  });

  it('scrolls to the target section and leaves the URL alone', () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: scrollIntoView });
    render(
      <>
        <StatusLine items={[{ id: 'needs-you', count: 3, label: 'need you', target: 'home-needs' }]} />
        <section id="home-needs">Needs you</section>
      </>,
    );
    const before = window.location.href;
    fireEvent.click(screen.getByTestId('home-status-needs-you'));
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(document.getElementById('home-needs'));
    expect(window.location.href).toBe(before);
  });
});
