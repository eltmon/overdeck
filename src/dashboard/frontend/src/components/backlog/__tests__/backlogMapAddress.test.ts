/** PAN-8032: the address of the full map on the Backlog page. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openIssueFromClick, registerDrawerHost } from '../../../lib/openIssue';
import { useDashboardStore } from '../../../lib/store';
import { navigateToBacklogMap, readBacklogMapParam, writeBacklogMapParam } from '../backlogMapAddress';

const address = () => window.location.pathname + window.location.search;
const onPopState = vi.fn();
let unregister: () => void;

beforeEach(() => {
  window.history.replaceState({}, '', '/backlog');
  useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } });
  unregister = registerDrawerHost();
  window.addEventListener('popstate', onPopState);
});
afterEach(() => {
  unregister();
  window.removeEventListener('popstate', onPopState);
  onPopState.mockReset();
});

describe('the map in the address', () => {
  it.each([['/backlog', null], ['/backlog?map=', null], ['/backlog?project=demo&map=pan-1', 'PAN-1']])('reads %s', (path, issueId) => {
    window.history.replaceState({}, '', path);
    expect(readBacklogMapParam()).toBe(issueId);
  });

  it('replaces the entry and keeps the rest of the address', () => {
    window.history.replaceState({ kept: true }, '', '/backlog?project=demo');
    const entries = window.history.length;
    writeBacklogMapParam('PAN-1');
    expect(address()).toBe('/backlog?project=demo&map=PAN-1');
    writeBacklogMapParam(null);
    expect(address()).toBe('/backlog?project=demo');
    expect(window.history.length).toBe(entries);
    expect(window.history.state).toEqual({ kept: true });
  });
});

describe('navigateToBacklogMap', () => {
  it('closes the drawer first, so the new address does not name the issue twice', () => {
    window.history.replaceState({}, '', '/pipeline?q=map');
    openIssueFromClick('PAN-1');
    expect(address()).toContain('issue=PAN-1');
    let drawerAtNews: string | null | undefined;
    onPopState.mockImplementation(() => { drawerAtNews = useDashboardStore.getState().drawer.issueId; });
    navigateToBacklogMap('demo', 'PAN-1');
    expect(address()).toBe('/backlog?project=demo&map=PAN-1');
    expect(onPopState).toHaveBeenCalledTimes(1);
    expect(drawerAtNews).toBeNull();
  });

  it('leaves the address of the full page alone, and needs no project', () => {
    window.history.replaceState({}, '', '/issues/PAN-1?tab=overview');
    const replace = vi.spyOn(window.history, 'replaceState');
    navigateToBacklogMap(null, 'PAN-1');
    expect(replace).not.toHaveBeenCalled();
    replace.mockRestore();
    expect(address()).toBe('/backlog?map=PAN-1');
  });
});
