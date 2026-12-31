/** PAN-6033, PAN-8034 — where a link of Home leads. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const openIssueAddress = vi.fn((path: string) => path.startsWith('/issues/'));
vi.mock('../../../lib/openIssue', () => ({ openIssueAddress: (path: string) => openIssueAddress(path) }));

import { agentLabel, openPath } from '../homeLinks';

describe('openPath', () => {
  const popped = vi.fn();
  beforeEach(() => {
    window.history.replaceState({}, '', '/');
    window.addEventListener('popstate', popped);
  });
  afterEach(() => {
    window.removeEventListener('popstate', popped);
    vi.restoreAllMocks();
    popped.mockClear();
  });

  it('goes to a page of the dashboard without a reload', () => {
    openPath('/knowledge');
    expect(window.location.pathname).toBe('/knowledge');
    expect(popped).toHaveBeenCalledTimes(1);
  });

  it('leaves the address of an issue to the drawer', () => {
    openPath('/issues/PAN-1');
    expect(openIssueAddress).toHaveBeenCalledWith('/issues/PAN-1');
    expect(window.location.pathname).toBe('/');
    expect(popped).not.toHaveBeenCalled();
  });

  it('opens a page on GitHub in a new tab', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    openPath('https://github.com/acme/demo/pull/9');
    expect(open).toHaveBeenCalledWith('https://github.com/acme/demo/pull/9', '_blank', 'noopener,noreferrer');
    expect(window.location.pathname).toBe('/');
    expect(popped).not.toHaveBeenCalled();
  });
});

describe('agentLabel', () => {
  it('leaves out what is not known', () => {
    expect(agentLabel({ role: 'work', runtime: undefined, model: 'claude-opus-5-6' })).toBe('work · claude-opus-5-6');
    expect(agentLabel(undefined)).toBe('');
  });
});
