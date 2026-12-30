import { beforeEach, describe, expect, it } from 'vitest';
import { getIssueIdFromPath } from '../App/routes';
import { useDashboardStore } from '../lib/store';

// PAN-8027: the drawer over the last surface is what the address of an issue without a project opens.
describe('direct issue route drawer lifecycle', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/issues/PAN-1234');
    useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } });
  });

  it('opens through the drawer store and closes onto the remembered parent surface', () => {
    const issueId = getIssueIdFromPath();
    expect(issueId).toBe('PAN-1234');

    useDashboardStore.getState().openIssueFromRoute(issueId!, '/board', window.location.pathname);
    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-1234', tab: 'conversation', tabSource: 'pending' });
    expect(window.location.pathname).toBe('/issues/PAN-1234');

    useDashboardStore.getState().closeIssue();
    expect(window.location.pathname).toBe('/board');
    expect(useDashboardStore.getState().drawer).toEqual({ issueId: null, tab: 'overview' });

    useDashboardStore.getState().syncDrawerFromUrl();
    expect(useDashboardStore.getState().drawer).toEqual({ issueId: null, tab: 'overview' });
  });

  it('preserves a newly selected lens when the direct-linked drawer closes', () => {
    useDashboardStore.getState().openIssueFromRoute('PAN-1234', '/pipeline', window.location.pathname);
    window.history.pushState(null, '', '/board');

    useDashboardStore.getState().closeIssue();
    expect(window.location.pathname).toBe('/board');
    expect(useDashboardStore.getState().drawer).toEqual({ issueId: null, tab: 'overview' });

    useDashboardStore.getState().syncDrawerFromUrl();
    expect(window.location.pathname).toBe('/board');
    expect(useDashboardStore.getState().drawer).toEqual({ issueId: null, tab: 'overview' });
  });

  it('honors an explicit ?tab= deep-link over the opening-tab rule', () => {
    window.history.replaceState(null, '', '/issues/PAN-1234?tab=files');
    useDashboardStore.getState().openIssueFromRoute('PAN-1234', '/board', window.location.pathname);
    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-1234', tab: 'files' });
  });

  it('carries an ?agent= deep-link into the drawer state', () => {
    window.history.replaceState(null, '', '/issues/PAN-1234?tab=terminal&agent=agent-pan-1234-review');
    useDashboardStore.getState().openIssueFromRoute('PAN-1234', '/board', window.location.pathname);
    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-1234', tab: 'terminal', agentId: 'agent-pan-1234-review' });
  });

  it('opens on Conversation when no ?tab= is present and the store is not bootstrapped', () => {
    useDashboardStore.getState().openIssueFromRoute('PAN-1234', '/board', window.location.pathname);
    expect(useDashboardStore.getState().drawer.tab).toBe('conversation');
  });
});
