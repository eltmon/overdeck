/** /epics/<key> is the page of one epic, and /epics alone is All workspaces (PAN-7139). */
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

import { navigateToEpic } from '../components/epics/openEpic';
import { AppRoutes } from './AppRoutes';
import { getEpicRouteFromPath, getTabFromPath } from './routes';

vi.mock('../components/epics/EpicPage', () => ({ EpicPage: ({ epicKey }: { epicKey: string }) => <div data-testid="epic-page-stub">{epicKey}</div> }));
vi.mock('../components/workspace/TicketWorkspacesPage', () => ({ TicketWorkspacesPage: () => <div data-testid="all-workspaces-stub" /> }));
vi.mock('./BackendConnectionBoundary', () => ({ BackendConnectionBoundary: ({ children }: { children: ReactNode }) => <>{children}</> }));

afterEach(() => { window.history.replaceState(null, '', '/'); });

/** What the app renders for the address in the bar, as after a load, a reload or Back. */
const renderAddress = () => render(
  <AppRoutes {...({ activeTab: getTabFromPath(), epicRouteKey: getEpicRouteFromPath() } as unknown as Parameters<typeof AppRoutes>[0])} />,
);

describe('the /epics route', () => {
  it('renders the page of the key in the address, in upper case', async () => {
    window.history.replaceState(null, '', '/epics/abc-12');
    expect(getTabFromPath()).toBe('epic');
    renderAddress();
    expect(await screen.findByTestId('epic-page-stub')).toHaveTextContent('ABC-12');
  });

  it('renders All workspaces without a key', async () => {
    window.history.replaceState(null, '', '/epics');
    expect(getEpicRouteFromPath()).toBeNull();
    renderAddress();
    expect(await screen.findByTestId('all-workspaces-stub')).toBeInTheDocument();
  });

  it('opens an epic with one history entry and tells the app, which reads the address again', () => {
    const seen: Array<string | null> = [];
    const onPopState = () => seen.push(getEpicRouteFromPath());
    window.addEventListener('popstate', onPopState);
    const before = window.history.length;
    navigateToEpic(' abc-12 ');
    navigateToEpic('acme/web#7');
    window.removeEventListener('popstate', onPopState);
    expect(seen).toEqual(['ABC-12', 'ACME/WEB#7']);
    expect(window.history.length).toBe(before + 2);
    expect(window.history.state).toEqual({ tab: 'epic' });
  });
});
