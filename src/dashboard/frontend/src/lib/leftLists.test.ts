import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  chooseLeftList, LEFT_LISTS_KEY, projectListsOf, reloadLeftLists, revealLeftList, setConversationFilters, setIssueFilters, toggleListFolded, useLeftLists,
} from './leftLists';

const lists = (key: string | null) => projectListsOf(useLeftLists.getState(), key);

beforeEach(() => { localStorage.clear(); reloadLeftLists(); });
afterEach(() => localStorage.clear());

describe('leftLists (PAN-7480 D-5)', () => {
  it('starts on Conversations, as tabs, with everything closed', () => {
    expect(lists('alpha')).toEqual({
      tab: 'conversations', conversations: { favorites: false, scope: 'active', origin: 'mine' }, issues: { filter: 'open', agents: 'all', sort: 'default' },
    });
    expect(useLeftLists.getState()).toMatchObject({ layout: 'tabs', folded: { conversations: false, issues: false }, mergedOpen: false, workspacesOpen: false });
  });

  it('takes the filters of a project without an entry from the old keys', () => {
    localStorage.setItem('mc-conv-tab', 'favorites');
    localStorage.setItem('overdeck.ui.leftColumnConversationScope', 'all');
    localStorage.setItem('overdeck.ui.leftColumnConversationOrigin', 'agents');
    reloadLeftLists();
    expect(lists('alpha').conversations).toEqual({ favorites: true, scope: 'all', origin: 'agents' });
    // A choice in one project does not reset the others.
    setConversationFilters('beta', { origin: 'all' });
    expect(lists('beta').conversations).toEqual({ favorites: true, scope: 'all', origin: 'all' });
    expect(lists('alpha').conversations.origin).toBe('agents');
  });

  it('keeps tab and filters per project, and layout, folds and groups for all, over a reload', () => {
    chooseLeftList('alpha', 'issues');
    setIssueFilters('alpha', { filter: 'working', agents: 'failed', sort: 'state' });
    setConversationFilters('beta', { favorites: true });
    toggleListFolded('issues');
    useLeftLists.setState({ layout: 'both', mergedOpen: true });
    reloadLeftLists();
    expect(lists('alpha')).toMatchObject({ tab: 'issues', issues: { filter: 'working', agents: 'failed', sort: 'state' } });
    expect(lists('beta')).toMatchObject({ tab: 'conversations', conversations: { favorites: true }, issues: { filter: 'open' } });
    expect(useLeftLists.getState()).toMatchObject({ layout: 'both', folded: { conversations: false, issues: true }, mergedOpen: true, workspacesOpen: false });
  });

  it.each(['{', 'null', '[]', '7', '{"projects":{"alpha":7},"folded":null,"layout":"stack"}', '{"projects":{"alpha":{"tab":"x","issues":{"filter":1,"sort":"age"}}}}'])(
    'reads %s as defaults', (saved) => {
      const fresh = lists('alpha');
      localStorage.setItem(LEFT_LISTS_KEY, saved);
      reloadLeftLists();
      expect(lists('alpha')).toEqual(fresh);
      expect(useLeftLists.getState()).toMatchObject({ layout: 'tabs', folded: { conversations: false, issues: false } });
    });

  it('a reveal chooses the tab, unfolds that part only, and is never saved itself', () => {
    toggleListFolded('conversations');
    toggleListFolded('issues');
    revealLeftList('alpha', 'issues', 'ALP-1');
    expect(lists('alpha').tab).toBe('issues');
    expect(lists('beta').tab).toBe('conversations');
    expect(useLeftLists.getState()).toMatchObject({ folded: { conversations: true, issues: false }, pendingIssueRow: 'ALP-1', pendingReveal: null });
    expect(localStorage.getItem(LEFT_LISTS_KEY)).not.toMatch(/eveal|ALP-1/);
  });

  it('a reveal without a project waits, and one with a project ends the wait', () => {
    revealLeftList(null, 'conversations');
    expect(useLeftLists.getState().pendingReveal).toBe('conversations');
    revealLeftList('alpha', 'conversations');
    expect(useLeftLists.getState().pendingReveal).toBeNull();
  });
});
