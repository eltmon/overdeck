import { describe, expect, it, vi } from 'vitest';

import { registerDrawerHost } from '../../lib/openIssue';
import { useDashboardStore } from '../../lib/store';
import { gatherPrsAction } from './gatherPrsAction';

describe('gatherPrsAction (PAN-7144)', () => {
  const known = [{ identifier: 'PAN-12' }];

  it.each([['gather jira-9', 'JIRA-9'], ['gather US123', 'US123'], ['pan-12', 'PAN-12']])('%s opens the gather panel of %s', (query, key) => {
    const action = gatherPrsAction(query, known, vi.fn());
    expect(action.label).toBe(`Gather PRs from other projects for ${key}`);
    expect(action.keywords).toEqual([query]);
    action.onSelect();
    expect(window.location.pathname + window.location.search).toBe(`/issues/${key}?tab=gather`);
    window.history.replaceState(null, '', '/');
  });

  it('opens the drawer over the current page, with the gather panel (PAN-8029)', () => {
    const unregister = registerDrawerHost();
    window.history.replaceState(null, '', '/context');
    gatherPrsAction('gather jira-9', known, vi.fn()).onSelect();
    expect(useDashboardStore.getState().drawer).toMatchObject({ issueId: 'JIRA-9', tab: 'gather' });
    expect(window.location.pathname).toBe('/context');
    useDashboardStore.getState().closeIssue();
    unregister();
    window.history.replaceState(null, '', '/');
  });

  it('asks for a key when there is none, and does not take ordinary text for one', () => {
    const setQuery = vi.fn();
    const action = gatherPrsAction('gpt-5', known, setQuery);
    expect(action).toMatchObject({ label: 'Gather PRs from other projects…', keepOpen: true });
    expect(action.keywords).not.toContain('gpt-5');
    action.onSelect();
    expect(setQuery).toHaveBeenCalledWith('gather ');
  });
});
