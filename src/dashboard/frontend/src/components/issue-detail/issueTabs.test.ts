import { describe, expect, it } from 'vitest';
import { ISSUE_DETAIL_TABS, entryClickValue, openingIssueTab, resolveIssueTab, shownIssueTab } from './issueTabs';

describe('resolveIssueTab', () => {
  it.each([
    ['conversation', 'session', 'conversation', 'conversation'],
    ['session', 'session', 'conversation', 'conversation'],
    ['short', 'session', 'short', 'short'],
    ['terminal', 'session', 'terminal', 'terminal'],
    ['tasks', 'tasks', null, 'tasks'],
    ['folder', 'folder', null, 'folder'],
    ['plan', 'plan', 'map', 'plan'],
    ['prd', 'plan', 'prd', 'prd'],
    ['files', 'changes', 'files', 'files'],
    ['changes', 'changes', 'files', 'files'],
    ['code', 'changes', 'checks', 'checks'],
    ['checks', 'changes', 'checks', 'checks'],
    ['artifacts', 'changes', 'artifacts', 'artifacts'],
    ['acceptance', 'changes', 'acceptance', 'acceptance'],
    ['repositories', 'repositories', null, 'repositories'],
    ['gather', 'repositories', null, 'gather'],
    ['activity', 'activity', 'feed', 'activity'],
    ['timeline', 'activity', 'feed', 'activity'],
    ['history', 'activity', 'history', 'history'],
    ['discussion', 'discussion', null, 'discussion'],
    ['team', 'team', null, 'team'],
    ['notes', 'team', null, 'team'],
    ['decisions', 'decisions', null, 'decisions'],
    ['skills', 'skills', null, 'skills'],
    ['overview', 'overview', null, 'overview'],
    ['costs', 'overview', null, 'overview'],
    ['ship', 'overview', null, 'overview'],
  ])('maps every tab value: %s', (value, entry, view, expected) => {
    expect(resolveIssueTab(value)).toEqual({ entry, view, value: expected });
  });

  it('returns null for an unknown value, an empty string, null, and the object-prototype names constructor and toString', () => {
    expect(resolveIssueTab('bogus')).toBeNull();
    expect(resolveIssueTab('')).toBeNull();
    expect(resolveIssueTab(null)).toBeNull();
    expect(resolveIssueTab('constructor')).toBeNull();
    expect(resolveIssueTab('toString')).toBeNull();
  });
});

describe('entryClickValue', () => {
  it('keeps the current view inside the entry', () => {
    expect(entryClickValue('session', 'terminal')).toBe('terminal');
    expect(entryClickValue('session', 'short')).toBe('short');
    expect(entryClickValue('changes', 'checks')).toBe('checks');
  });

  it('returns the entry default from another tab', () => {
    expect(entryClickValue('changes', 'conversation')).toBe('files');
    expect(entryClickValue('activity', 'overview')).toBe('activity');
    expect(entryClickValue('overview', 'files')).toBe('overview');
  });
});

describe('shownIssueTab', () => {
  it.each(['repositories', 'gather'])('%s shows Overview for one repository and Repositories otherwise', (tab) => {
    expect(shownIssueTab(tab, 'one', 'none')).toBe('overview');
    expect(shownIssueTab(tab, 'several', 'none')).toBe('repositories');
    expect(shownIssueTab(tab, 'loading', 'none')).toBe('repositories');
    expect(shownIssueTab(tab, 'unreadable', 'none')).toBe('repositories');
  });

  it('folder shows Overview without a folder, and Folder while the list is not known', () => {
    expect(shownIssueTab('folder', 'one', 'none')).toBe('overview');
    for (const state of ['here', 'loading', 'failed'] as const) expect(shownIssueTab('folder', 'one', state)).toBe('folder');
  });

  it.each(['several', 'one', 'loading', 'unreadable'] as const)('leaves every other value as it is (%s)', (state) => {
    for (const tab of ['overview', 'files', 'terminal', 'bogus', '']) expect(shownIssueTab(tab, state, 'here')).toBe(tab);
  });
});

describe('ISSUE_DETAIL_TABS', () => {
  it('lists Overview first and labels it Overview', () => {
    expect(ISSUE_DETAIL_TABS[0]).toEqual({ id: 'overview', label: 'Overview' });
    expect(ISSUE_DETAIL_TABS.map((tab) => tab.id)).toEqual([
      'overview', 'session', 'tasks', 'plan', 'changes', 'repositories', 'activity', 'decisions', 'discussion', 'team', 'skills', 'folder',
    ]);
    expect(ISSUE_DETAIL_TABS.some((tab) => (tab.label as string) === 'Details')).toBe(false);
  });
});

describe('openingIssueTab', () => {
  it('opens Conversation on the waiting agent when an agent has a pending question', () => {
    const result = openingIssueTab({
      state: 'backlog',
      attention: null,
      agents: [
        { id: 'ended-waiting', ended: true, hasPendingQuestion: true },
        { id: 'live-quiet', ended: false },
        { id: 'live-waiting', ended: false, hasPendingQuestion: true },
      ],
    });
    expect(result).toStrictEqual({ value: 'conversation', agentId: 'live-waiting' });
  });

  it('opens Conversation when attention is needs-you and no agent carries the question', () => {
    const result = openingIssueTab({ state: 'backlog', attention: 'needs-you', agents: [] });
    expect(result).toStrictEqual({ value: 'conversation' });
  });

  it('opens Conversation when an agent is live', () => {
    const result = openingIssueTab({ state: 'planned', attention: null, agents: [{ id: 'live-1', ended: false }] });
    expect(result).toStrictEqual({ value: 'conversation' });
  });

  it('ignores ended agents', () => {
    const result = openingIssueTab({
      state: 'planned',
      attention: null,
      agents: [{ id: 'ended-waiting', ended: true, hasPendingQuestion: true }],
    });
    expect(result).toStrictEqual({ value: 'plan' });
  });

  it.each([
    ['working'],
    ['in-review'],
    ['changes-requested'],
  ])('opens Conversation for %s', (state) => {
    const result = openingIssueTab({ state, attention: null, agents: [] });
    expect(result).toStrictEqual({ value: 'conversation' });
  });

  it('opens Plan for planned', () => {
    const result = openingIssueTab({ state: 'planned', attention: null, agents: [] });
    expect(result).toStrictEqual({ value: 'plan' });
  });

  it.each([
    ['backlog'],
    ['parked'],
    ['ready'],
    ['merged'],
    ['closed'],
    [null],
    [undefined],
  ])('opens Overview for %s', (state) => {
    const result = openingIssueTab({ state, attention: null, agents: [] });
    expect(result).toStrictEqual({ value: 'overview' });
  });
});
