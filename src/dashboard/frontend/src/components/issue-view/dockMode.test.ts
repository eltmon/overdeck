import { describe, expect, it } from 'vitest';
import { ISSUE_DETAIL_TABS, resolveIssueTab } from '../issue-detail/issueTabs';
import { dockMode, type DockSession } from './dockMode';

const LIVE: DockSession = { live: true, elsewhere: false };
const ENDED: DockSession = { live: false, elsewhere: false };
const ELSEWHERE: DockSession = { live: true, elsewhere: true };

const modeOn = (tab: string, session: DockSession | null) => {
  const { entry, view } = resolveIssueTab(tab)!;
  return dockMode(entry, view, session);
};

describe('dockMode', () => {
  it.each([LIVE, ENDED, ELSEWHERE])('the Conversation tab has its own input for a shown session (%o)', (session) => {
    expect(modeOn('conversation', session)).toBe('none');
    expect(modeOn('terminal', session)).toBe('none');
  });

  it('without a session every tab starts a conversation, also the Conversation tab', () => {
    for (const { id } of ISSUE_DETAIL_TABS) expect(modeOn(id, null)).toBe('first');
    expect(modeOn('terminal', null)).toBe('first');
  });

  it.each(ISSUE_DETAIL_TABS.filter(({ id }) => id !== 'session' && id !== 'folder').map(({ id }) => id))('%s writes to a live session, and starts a new one after an ended one', (tab) => {
    expect(modeOn(tab, LIVE)).toBe('session');
    expect(modeOn(tab, ENDED)).toBe('first');
  });

  it('a session of another machine has a line, live or not', () => {
    expect(modeOn('overview', ELSEWHERE)).toBe('elsewhere');
    expect(modeOn('overview', { live: false, elsewhere: true })).toBe('elsewhere');
  });

  it('Folder has the live terminal as its input, and the message box without one (PAN-8030)', () => {
    expect(modeOn('folder', LIVE)).toBe('none');
    expect(modeOn('folder', ENDED)).toBe('first');
    expect(modeOn('folder', ELSEWHERE)).toBe('elsewhere');
  });

  it('a failed folder list hides the terminal, so a live session gets the message box (PAN-8079)', () => {
    const { entry, view } = resolveIssueTab('folder')!;
    expect(dockMode(entry, view, LIVE, true)).toBe('session');
    expect(dockMode(entry, view, ENDED, true)).toBe('first');
    expect(dockMode(entry, view, ELSEWHERE, true)).toBe('elsewhere');
  });

  it('Short has the message box, because it is only read', () => {
    expect(modeOn('short', LIVE)).toBe('session');
    expect(modeOn('short', ENDED)).toBe('first');
  });

  it('an unknown tab still has a message box', () => {
    expect(dockMode(null, null, LIVE)).toBe('session');
  });
});
