import { afterEach, describe, expect, it, vi } from 'vitest';
import { homeUrl, loopRedirect, openHome } from './homeRoute';

afterEach(() => window.history.replaceState(null, '', '/'));

describe('homeRoute (PAN-8037)', () => {
  it('names the project of Home in the address', () => {
    expect(homeUrl()).toBe('/');
    expect(homeUrl(null)).toBe('/');
    expect(homeUrl('a b')).toBe('/?project=a+b');
  });

  it('openHome pushes one entry and tells the page', () => {
    const onPopState = vi.fn();
    window.addEventListener('popstate', onPopState);
    const before = window.history.length;
    openHome('overdeck');
    window.removeEventListener('popstate', onPopState);
    expect(`${window.location.pathname}${window.location.search}`).toBe('/?project=overdeck');
    expect(window.history.state).toEqual({ tab: 'home' });
    expect(window.history.length).toBe(before + 1);
    expect(onPopState).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['/loop', '', '/'],
    ['/work/loop', '?project=overdeck&q=x&phase=building', '/?project=overdeck'],
    ['/loop', '?projects=overdeck', '/?project=overdeck'],
    ['/loop', '?projects=a,b', '/'],
    ['/loop', '?project=c&projects=a', '/?project=c'],
    ['/work/loop', '?agent=agent-pan-1&tab=conversation&issue=PAN-1&project=a', '/?project=a&issue=PAN-1&tab=conversation&agent=agent-pan-1'],
    ['/loop', '?issue=PAN-1&project=', '/?issue=PAN-1'],
  ])('leads %s%s to %s', (path, search, target) => {
    expect(loopRedirect(path, search)).toBe(target);
  });

  it.each(['/', '/work/list', '/loops', '/flywheel'])('leaves %s alone', (path) => {
    expect(loopRedirect(path, '?project=a')).toBeNull();
  });
});
