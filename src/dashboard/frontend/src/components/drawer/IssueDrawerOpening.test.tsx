/** PAN-8168: the place of the drawer while its code loads. */
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';

import { useDashboardStore } from '../../lib/store';
import { IssueDrawerOpening } from './IssueDrawerOpening';

beforeEach(() => {
  window.history.replaceState(null, '', '/context?issue=PAN-101');
  useDashboardStore.setState({ drawer: { issueId: 'PAN-101', tab: 'overview' } });
});

it('says which issue opens, in the panel of the drawer', () => {
  render(<IssueDrawerOpening />);
  expect(screen.getByTestId('issue-drawer-opening')).toContainElement(screen.getByRole('status'));
  expect(screen.getByRole('status')).toHaveTextContent('Opening PAN-101…');
});

it('closes the issue on a press beside the panel, and not on one in it', () => {
  render(<IssueDrawerOpening />);
  fireEvent.click(screen.getByRole('status'));
  expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-101');
  fireEvent.click(screen.getByTestId('issue-drawer-opening-scrim'));
  expect(useDashboardStore.getState().drawer.issueId).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
});
