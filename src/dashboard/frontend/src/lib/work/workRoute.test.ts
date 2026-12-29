import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LAST_WORK_URL_KEY,
  WORK_ROUTE_EVENT,
  bouncesWhenExperimentalOff,
  isWorkTab,
  lastWorkTab,
  matchesWorkQuery,
  normalizeLegacyWorkUrl,
  rememberWorkUrl,
  setWorkFilter,
  useWorkRoute,
  workHrefWith,
  workLink,
  workUrlFor,
  workUrlForTab,
} from './workRoute';

function goTo(url: string): void {
  window.history.replaceState(null, '', url);
}

describe('Work route model (PAN-6510)', () => {
  beforeEach(() => {
    sessionStorage.clear();
    goTo('/');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
    goTo('/');
  });

  describe('normalizeLegacyWorkUrl', () => {
    it('maps legacy paths to Work paths and keeps the query and hash', () => {
      expect(normalizeLegacyWorkUrl('/pipeline', '?phase=ship&issue=PAN-1')).toBe('/work/list?phase=ship&issue=PAN-1');
      expect(normalizeLegacyWorkUrl('/loop', '', '#queue')).toBe('/work/loop#queue');
      expect(normalizeLegacyWorkUrl('/metrics', '')).toBe('/work/analytics');
      expect(normalizeLegacyWorkUrl('/work', '')).toBe('/work/board');
    });

    it('turns one legacy project into project= and drops several', () => {
      expect(normalizeLegacyWorkUrl('/board', '?projects=overdeck')).toBe('/work/board?project=overdeck');
      expect(normalizeLegacyWorkUrl('/board', '?projects=a,b')).toBe('/work/board');
    });

    it('returns null for a path that is not a legacy Work path', () => {
      expect(normalizeLegacyWorkUrl('/usage', '')).toBeNull();
      expect(normalizeLegacyWorkUrl('/work/board', '?project=a')).toBeNull();
    });
  });

  it('workUrlFor keeps only the shared Work parameters', () => {
    expect(workUrlFor('list', '?project=a&q=fix&phase=ship&issue=PAN-2&tab=overview'))
      .toBe('/work/list?project=a&q=fix&issue=PAN-2&tab=overview');
    expect(workUrlFor('board', '?project=&q=')).toBe('/work/board');
  });

  describe('workUrlForTab', () => {
    it('carries the shared parameters of the current Work URL', () => {
      goTo('/work/board?project=a&phase=x&issue=PAN-3');
      expect(workUrlForTab('pipeline')).toBe('/work/list?project=a&issue=PAN-3');
    });

    it('restores only project and q of the last Work URL when entering from outside', () => {
      goTo('/settings');
      rememberWorkUrl('/work/loop?q=x&issue=PAN-4');
      expect(workUrlForTab('pipeline')).toBe('/work/list?q=x');
    });

    it('opens the view with no parameters when nothing is remembered', () => {
      goTo('/settings');
      expect(workUrlForTab('pipeline')).toBe('/work/list');
    });

    it('treats an unreadable sessionStorage as nothing remembered', () => {
      goTo('/settings');
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('denied');
      });
      expect(workUrlForTab('loop')).toBe('/work/loop');
      expect(lastWorkTab()).toBe('kanban');
    });
  });

  it('lastWorkTab reads the view of the last Work URL, else Board', () => {
    expect(lastWorkTab()).toBe('kanban');
    rememberWorkUrl('/work/loop?q=x');
    expect(lastWorkTab()).toBe('loop');
    rememberWorkUrl('/work/nope');
    expect(lastWorkTab()).toBe('kanban');
  });

  it('bouncesWhenExperimentalOff exempts work tabs only', () => {
    expect(bouncesWhenExperimentalOff('metrics')).toBe(false);
    expect(bouncesWhenExperimentalOff('kanban')).toBe(false);
    expect(bouncesWhenExperimentalOff('agents')).toBe(true);
    expect(bouncesWhenExperimentalOff('settings')).toBe(false);
  });

  it('matchesWorkQuery compares trimmed lower-cased text', () => {
    expect(matchesWorkQuery(['PAN-12', 'Fix the Board'], ' board ')).toBe(true);
    expect(matchesWorkQuery(['PAN-12', 'x'], 'zzz')).toBe(false);
    expect(matchesWorkQuery(['PAN-12', null, undefined], '')).toBe(true);
    expect(matchesWorkQuery([null, '<b>x</b>'], '<b>')).toBe(true);
  });

  it('workLink sets project and issue when present', () => {
    expect(workLink('board', { project: 'overdeck', issue: 'PAN-9' })).toBe('/work/board?project=overdeck&issue=PAN-9');
    expect(workLink('board', { project: null })).toBe('/work/board');
  });

  it('PAN-6522: Feedback is a Work tab with its own path', () => {
    expect(isWorkTab('feedback')).toBe(true);
    expect(workLink('feedback', { project: 'p', issue: 'PAN-1' })).toBe('/work/feedback?project=p&issue=PAN-1');
    expect(workUrlFor('feedback', '?project=p&x=1')).toBe('/work/feedback?project=p');
  });

  it('PAN-6515: workLink adds the issue drawer tab after the issue', () => {
    expect(workLink('board', { project: 'p', issue: 'PAN-1', tab: 'acceptance' })).toBe('/work/board?project=p&issue=PAN-1&tab=acceptance');
    expect(workLink('board', { project: 'p' })).toBe('/work/board?project=p');
    expect(workLink('board', { project: 'p', issue: 'PAN-1', tab: '' })).toBe('/work/board?project=p&issue=PAN-1');
  });

  describe('setWorkFilter', () => {
    it('replaces history once, emits one event and remembers the Work URL', () => {
      goTo('/work/board?project=a');
      const replace = vi.spyOn(window.history, 'replaceState');
      const onRoute = vi.fn();
      window.addEventListener(WORK_ROUTE_EVENT, onRoute);
      setWorkFilter({ query: 'x' });
      window.removeEventListener(WORK_ROUTE_EVENT, onRoute);
      expect(replace).toHaveBeenCalledTimes(1);
      expect(onRoute).toHaveBeenCalledTimes(1);
      expect(window.location.search).toBe('?project=a&q=x');
      expect(sessionStorage.getItem(LAST_WORK_URL_KEY)).toBe('/work/board?project=a&q=x');
    });

    it('removes the project key for null and the query for an empty string', () => {
      goTo('/work/list?project=a&q=fix&issue=PAN-1');
      setWorkFilter({ project: null });
      expect(new URLSearchParams(window.location.search).has('project')).toBe(false);
      setWorkFilter({ query: '' });
      expect(window.location.search).toBe('?issue=PAN-1');
    });
  });

  it('useWorkRoute re-renders on a filter change and on popstate', () => {
    goTo('/work/board?project=a');
    const { result } = renderHook(() => useWorkRoute());
    expect(result.current).toEqual({ project: 'a', query: '' });
    act(() => setWorkFilter({ query: 'fix' }));
    expect(result.current).toEqual({ project: 'a', query: 'fix' });
    act(() => {
      goTo('/work/list');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(result.current).toEqual({ project: null, query: '' });
  });

  it('workHrefWith keeps the filter and the spend list, and leaves out the drawer (PAN-7871)', () => {
    const search = '?issue=PAN-1&tab=conversation&agent=agent-pan-1&spend=FLYWHEEL&q=fix&project=a&phase=ship';
    expect(workHrefWith(search, {})).toBe('/work/analytics?project=a&q=fix&spend=FLYWHEEL');
    expect(workHrefWith(search, { spend: null })).toBe('/work/analytics?project=a&q=fix');
    expect(workHrefWith('', { issue: 'PAN-2' })).toBe('/work/analytics?issue=PAN-2');
  });
});
