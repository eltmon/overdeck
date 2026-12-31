/** PAN-8088: a link to the tracker page of an own issue opens the drawer over the page. */
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useContext, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IssueDrawerAvailableContext } from '../../drawer/issueDrawerAvailableContext';
import { PlanFrame } from '../../xbrief/document/PlanFrame';
import { registerDrawerHost } from '../../../lib/openIssue';
import { useDashboardStore } from '../../../lib/store';
import { TrackerIssueLink, type TrackerIssueLinkProps } from '../TrackerIssueLink';

/** Rows as `registeredProjectRows` sends them for a GitHub and a Jira project. */
const PROJECTS = [
  { key: 'overdeck', name: 'Overdeck', path: '/p', linearTeam: 'PAN', issuePrefixes: ['PAN'], githubRepo: 'eltmon/overdeck', tracker: 'github', issueTracker: 'github' },
  { key: 'abc', name: 'ABC', path: '/a', linearTeam: 'ABC', issuePrefixes: ['ABC'], githubRepo: null, tracker: 'jira', issueTracker: 'jira', jiraSite: 'https://host.example/jira' },
];
const OWN = 'https://github.com/eltmon/overdeck/issues/8020';

const originalOpenIssue = useDashboardStore.getState().openIssue;
const originalDrawer = useDashboardStore.getState().drawer;
const openIssue = vi.fn();
let unregister = () => {};

beforeEach(() => {
  openIssue.mockReset();
  useDashboardStore.setState({ openIssue });
  unregister = registerDrawerHost();
});
afterEach(() => {
  unregister();
  useDashboardStore.setState({ openIssue: originalOpenIssue, drawer: originalDrawer });
});

function renderLink(props: Partial<TrackerIssueLinkProps> = {}, { projects = PROJECTS as unknown, drawer = true, around = (link: ReactNode) => link } = {}) {
  const client = new QueryClient();
  if (projects) client.setQueryData(['registered-projects'], projects);
  const rowClick = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <IssueDrawerAvailableContext.Provider value={drawer}>
        <div onClick={rowClick}>{around(<TrackerIssueLink href={OWN} {...props}>link</TrackerIssueLink>)}</div>
      </IssueDrawerAvailableContext.Provider>
    </QueryClientProvider>,
  );
  return { rowClick };
}

/** Whether the browser still opens the address after the click. */
const click = (init?: MouseEventInit) => fireEvent.click(screen.getByRole('link', { name: 'link' }), init);

function DrawerSignal() {
  return <p>drawer: {String(useContext(IssueDrawerAvailableContext))}</p>;
}

describe('TrackerIssueLink', () => {
  it('tracker-issue-link.ac1: opens the drawer on a plain click, and neither the caller nor the row gets it', () => {
    const onClick = vi.fn();
    const { rowClick } = renderLink({ onClick, className: 'own' });

    expect(click()).toBe(false);

    expect(openIssue).toHaveBeenCalledExactlyOnceWith('PAN-8020', undefined, OWN, undefined);
    expect(onClick).not.toHaveBeenCalled();
    expect(rowClick).not.toHaveBeenCalled();
    const link = screen.getByRole('link', { name: 'link' });
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link).toHaveClass('own');
  });

  it('opens the drawer for a Jira address on the site of the project, and not on another site', () => {
    renderLink({ href: 'https://host.example/jira/browse/ABC-12' });
    expect(click()).toBe(false);
    expect(openIssue).toHaveBeenCalledExactlyOnceWith('ABC-12', undefined, 'https://host.example/jira/browse/ABC-12', undefined);
  });

  it('leaves another Jira site to the browser and the caller', () => {
    const onClick = vi.fn();
    renderLink({ href: 'https://other.example/jira/browse/ABC-12', onClick });
    expect(click()).toBe(true);
    expect(onClick).toHaveBeenCalledOnce();
    expect(openIssue).not.toHaveBeenCalled();
  });

  it('tracker-issue-link.ac2: a modified click opens the address, without the drawer, the caller or the row', () => {
    const onClick = vi.fn();
    const { rowClick } = renderLink({ onClick });

    for (const init of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }]) expect(click(init)).toBe(true);
    expect(fireEvent(screen.getByRole('link', { name: 'link' }), new MouseEvent('auxclick', { bubbles: true, button: 1 }))).toBe(true);

    expect(openIssue).not.toHaveBeenCalled();
    expect(onClick).not.toHaveBeenCalled();
    expect(rowClick).not.toHaveBeenCalled();
  });

  it('opens the address of the issue the drawer already shows, so that its tab stays', () => {
    useDashboardStore.setState({ drawer: { issueId: 'PAN-8020', tab: 'plan' } });
    const onClick = vi.fn();
    const { rowClick } = renderLink({ onClick });

    expect(click()).toBe(true);

    expect(openIssue).not.toHaveBeenCalled();
    expect(onClick).not.toHaveBeenCalled();
    expect(rowClick).not.toHaveBeenCalled();
  });

  it('opens the address of the issue whose full page shows, also with an ID in another case (PAN-8072)', () => {
    window.history.replaceState(null, '', '/command-deck/overdeck/pan-8020');
    renderLink();
    expect(click()).toBe(true);
    expect(openIssue).not.toHaveBeenCalled();
    useDashboardStore.setState({ drawer: { issueId: 'PAN-1', tab: 'plan' } });
    expect(click()).toBe(false);
    expect(openIssue).toHaveBeenCalledOnce();
    window.history.replaceState(null, '', '/');
  });

  it('gives the click to the caller while the projects are not read', () => {
    const onClick = vi.fn();
    renderLink({ onClick }, { projects: null });
    expect(click()).toBe(true);
    expect(onClick).toHaveBeenCalledOnce();
    expect(openIssue).not.toHaveBeenCalled();
  });

  it('tracker-issue-link.ac4: opens the address inside the plan that covers the window, and the drawer in a plan pane', () => {
    for (const overlay of [true, false]) {
      const { unmount } = render(
        <IssueDrawerAvailableContext.Provider value>
          <PlanFrame label="plan" overlay={overlay}><DrawerSignal /></PlanFrame>
        </IssueDrawerAvailableContext.Provider>,
      );
      expect(screen.getByLabelText('plan').shadowRoot?.textContent).toContain(`drawer: ${!overlay}`);
      unmount();
    }
  });

  it('is a plain link without the drawer and for another address, without a query provider', () => {
    const onClick = vi.fn();
    render(
      <>
        <TrackerIssueLink href={OWN} onClick={onClick}>no drawer</TrackerIssueLink>
        <IssueDrawerAvailableContext.Provider value>
          <TrackerIssueLink href="https://github.com/eltmon/overdeck/pull/1" onClick={onClick}>pull request</TrackerIssueLink>
        </IssueDrawerAvailableContext.Provider>
      </>,
    );
    for (const name of ['no drawer', 'pull request']) expect(fireEvent.click(screen.getByRole('link', { name }))).toBe(true);
    expect(onClick).toHaveBeenCalledTimes(2);
    expect(openIssue).not.toHaveBeenCalled();
  });
});
