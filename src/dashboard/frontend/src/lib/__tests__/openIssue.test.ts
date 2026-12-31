/** PAN-8027: the one door that opens an issue from a click. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { navigateToIssue } from '../../components/AgentPillPopoverRow';
import { openPath } from '../../components/home/advanced/homeLinks';
import { navigateToDecisionSubject } from '../navigateToDecision';
import { issueAddress, issueOfAddress, openIssueAddress, registerDrawerHost } from '../openIssue';
import { useDashboardStore } from '../store';
import { useTerminalFocusRequest } from '../terminalFocusRequest';

const address = () => window.location.pathname + window.location.search;
const terminalSubject = { id: 'agent-pan-1', source: 'agent', issueId: 'PAN-1', view: 'terminal' } as const;
const popstate = vi.fn();

beforeEach(() => {
  window.history.replaceState(null, '', '/usage?metric=cost');
  useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' }, bootstrapComplete: false });
  useTerminalFocusRequest.setState({ key: null });
  popstate.mockClear();
  window.addEventListener('popstate', popstate);
});
afterEach(() => { window.removeEventListener('popstate', popstate); });

describe('in the window that shows the drawer', () => {
  let leave: () => void;
  beforeEach(() => { leave = registerDrawerHost(); });
  afterEach(() => leave());

  it.each([
    ['navigateToIssue', () => navigateToIssue('PAN-1')],
    ['openPath', () => openPath('/issues/PAN-1')],
    ['navigateToDecisionSubject', () => navigateToDecisionSubject({ id: 'a', source: 'agent', issueId: 'PAN-1' })],
  ])('%s opens the drawer over the same page and sends no popstate', (_name, open) => {
    open();
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-1');
    expect(address()).toBe('/usage?metric=cost&issue=PAN-1');
    expect(popstate).not.toHaveBeenCalled();
  });

  it('keeps the tab and the agent of a terminal, and still asks for its focus', () => {
    navigateToDecisionSubject(terminalSubject);
    expect(useDashboardStore.getState().drawer).toMatchObject({ issueId: 'PAN-1', tab: 'terminal', agentId: 'agent-pan-1' });
    expect(address()).toBe('/usage?metric=cost&issue=PAN-1&tab=terminal&agent=agent-pan-1');
    expect(useTerminalFocusRequest.getState().key).toBe('agent-pan-1');
  });

  it('leaves every other path to its page', () => {
    openPath('/conv/7');
    expect(address()).toBe('/conv/7');
    expect(popstate).toHaveBeenCalledTimes(1);
    expect(useDashboardStore.getState().drawer.issueId).toBeNull();
  });
});

describe('in a window without the drawer', () => {
  it.each([
    ['navigateToIssue', () => navigateToIssue('PAN-1'), '/issues/PAN-1'],
    ['openPath', () => openPath('/issues/PAN-1?tab=files'), '/issues/PAN-1?tab=files'],
    ['navigateToDecisionSubject', () => navigateToDecisionSubject(terminalSubject), '/issues/PAN-1?tab=terminal&agent=agent-pan-1'],
  ])('%s goes to the address of the issue', (_name, open, expected) => {
    open();
    expect(address()).toBe(expected);
    expect(popstate).toHaveBeenCalledTimes(1);
    expect(useDashboardStore.getState().drawer.issueId).toBeNull();
  });

  it('is what remains after the last host leaves', () => {
    const first = registerDrawerHost();
    const second = registerDrawerHost();
    first();
    first();
    expect(openIssueAddress('/issues/PAN-1')).toBe(true);
    second();
    expect(openIssueAddress('/issues/PAN-1')).toBe(false);
  });
});

describe('issueAddress', () => {
  it.each([
    ['/issues/PAN-1', 'PAN-1', undefined],
    ['/issues/US%20123?tab=plan', 'US 123', { tab: 'plan' }],
    ['/issues/PAN-1?tab=terminal&agent=a', 'PAN-1', { tab: 'terminal', agentId: 'a' }],
  ])('writes %s, and issueOfAddress reads it back', (path, issueId, target) => {
    expect(issueAddress(issueId, target)).toBe(path);
    expect(issueOfAddress(path)).toEqual({ issueId, ...target });
  });
});

describe('issueOfAddress', () => {
  it.each([
    ['/issues/PAN-1', { issueId: 'PAN-1' }],
    ['/issues/US%20123?tab=plan', { issueId: 'US 123', tab: 'plan' }],
    ['/issues/PAN-1?tab=terminal&agent=a', { issueId: 'PAN-1', tab: 'terminal', agentId: 'a' }],
    ['/issues', null],
    ['/issues/PAN-1/files', null],
    ['https://example.com/issues/PAN-1', null],
    ['/work/board?issue=PAN-1', null],
  ])('reads %s', (path, expected) => {
    expect(issueOfAddress(path)).toEqual(expected);
  });
});
