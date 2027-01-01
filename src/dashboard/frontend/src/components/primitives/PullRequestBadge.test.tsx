/** PAN-8072: in a row that is a link, a click on the badge opens the pull request and only that. */
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { IssueAnchor } from '../issue-link/IssueAnchor';
import { PullRequestBadge } from './PullRequestBadge';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('opens the pull request on a plain, a Ctrl and a middle click, and never the row', () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  const onOpen = vi.fn();
  const url = 'https://github.com/eltmon/overdeck/pull/7';
  render(<IssueAnchor issueId="PAN-1" onOpen={onOpen}>Row <PullRequestBadge link={{ url, number: 7, repository: 'eltmon/overdeck', snapshot: null }} /></IssueAnchor>);
  const badge = screen.getByRole('link', { name: 'eltmon/overdeck #7 · not synced yet' });
  const clicks = [
    createEvent.click(badge),
    createEvent.click(badge, { ctrlKey: true }),
    createEvent('auxclick', badge, { button: 1, bubbles: true, cancelable: true }, { EventType: 'MouseEvent' }),
  ];
  for (const click of clicks) {
    fireEvent(badge, click);
    expect(click.defaultPrevented).toBe(true);
  }
  // happy-dom follows a link before React's listener at the root can prevent it, so its own `_self` call is left out.
  expect(open.mock.calls.filter(([, target]) => target === '_blank')).toEqual(clicks.map(() => [url, '_blank', 'noopener,noreferrer']));
  expect(onOpen).not.toHaveBeenCalled();
});
