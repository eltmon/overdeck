import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { NO_ISSUE_STATE_GAPS } from '../../lib/needsYouPush';
import { GapLine } from './GapLine';

afterEach(() => window.history.pushState({}, '', '/'));

describe('GapLine (PAN-7746)', () => {
  it.each([
    ['orca', '/command-deck/orca'],
    ['my repo', '/command-deck/my%20repo'],
  ])('opens the Home of %s on a click of its name', (key, path) => {
    const onOpen = vi.fn();
    const popped = vi.fn();
    window.addEventListener('popstate', popped);
    render(<GapLine gaps={{ ...NO_ISSUE_STATE_GAPS, unreadable: [{ key, name: key }] }} onOpen={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: key }));
    window.removeEventListener('popstate', popped);
    expect(window.location.pathname).toBe(path);
    expect(onOpen).toHaveBeenCalledOnce();
    expect(popped).toHaveBeenCalledOnce();
  });

  it('makes a button of no other project', () => {
    const { container } = render(<GapLine gaps={{ ...NO_ISSUE_STATE_GAPS, waiting: [{ key: 'a', name: 'A' }], old: [{ key: 'b', name: 'B' }] }} />);
    expect(container).toHaveTextContent('Not complete: still reading A; 1 project not checked lately.');
    expect(screen.queryByRole('button')).toBeNull();
  });
});
