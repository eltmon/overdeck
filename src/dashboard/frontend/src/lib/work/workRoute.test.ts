import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LAST_WORK_URL_KEY,
  WORK_ROUTE_EVENT,
  WORK_VIEWS,
  bouncesWhenExperimentalOff,
  clearWorkFilters,
  isWorkTab,
  lastWorkTab,
  matchesWorkQuery,
  normalizeLegacyWorkUrl,
  rememberWorkUrl,
  setWorkFilter,
  useWorkFilters,
  useWorkRoute,
  workHrefWith,
  workLink,
  workUrlFor,
  workUrlForTab,
} from './workRoute';
import { NO_WORK_FILTERS } from './workFilters';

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
      expect(normalizeLegacyWorkUrl('/pipeline', '', '#top')).toBe('/work/list#top');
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
    expect(workUrlFor('list', '?project=a&q=fix&spend=FLYWHEEL&issue=PAN-2&tab=overview'))
      .toBe('/work/list?project=a&q=fix&issue=PAN-2&tab=overview');
    expect(workUrlFor('board', '?project=&q=')).toBe('/work/board');
  });

  it('PAN-8035: workUrlFor carries the filters to every Work tab, in their present form', () => {
    const filters = 'show=canceled&phase=building&blocked=1&noPr=1&ready=1&closedOut=1&done=all&sort=open&group=label';
    for (const view of ['board', 'list', 'merge', 'analytics', 'feedback'] as const) {
      expect(workUrlFor(view, `?project=a&q=fix&${filters}`)).toBe(`/work/${view}?project=a&q=fix&${filters}`);
    }
    expect(workUrlFor('board', '?phase=ship&blocked')).toBe('/work/board?phase=review&blocked=1');
    expect(workUrlFor('board', '?phase=nothing&sort=x')).toBe('/work/board');
  });

  describe('workUrlForTab', () => {
    it('carries the shared parameters of the current Work URL', () => {
      goTo('/work/board?project=a&phase=x&issue=PAN-3');
      expect(workUrlForTab('pipeline')).toBe('/work/list?project=a&issue=PAN-3');
    });

    it('PAN-8035: keeps the filters between the tabs, and restores none when a person enters Work from outside', () => {
      goTo('/work/board?project=a&q=fix&phase=building&closedOut=1&show=canceled');
      expect(workUrlForTab('pipeline')).toBe('/work/list?project=a&q=fix&show=canceled&phase=building&closedOut=1');
      rememberWorkUrl('/work/board?project=a&q=fix&phase=building&closedOut=1&show=canceled');
      goTo('/settings');
      expect(workUrlForTab('kanban')).toBe('/work/board?project=a&q=fix');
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
      expect(workUrlForTab('pipeline')).toBe('/work/list');
      expect(lastWorkTab()).toBe('kanban');
    });
  });

  it('lastWorkTab reads the view of the last Work URL, else Board', () => {
    expect(lastWorkTab()).toBe('kanban');
    rememberWorkUrl('/work/list?q=x');
    expect(lastWorkTab()).toBe('pipeline');
    // PAN-8037: Loop ended, so a Work URL of it opens the Board, and no page keeps its address.
    rememberWorkUrl('/work/loop?q=x');
    expect(lastWorkTab()).toBe('kanban');
    expect(workUrlForTab(lastWorkTab())).toBe('/work/board?q=x');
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
    expect(workLink('board', { show: 'flywheel' })).toBe('/work/board?show=flywheel');
  });

  it('PAN-6522: Feedback is a Work tab with its own path', () => {
    expect(isWorkTab('feedback')).toBe(true);
    expect(workLink('feedback', { project: 'p', issue: 'PAN-1' })).toBe('/work/feedback?project=p&issue=PAN-1');
    expect(workUrlFor('feedback', '?project=p&x=1')).toBe('/work/feedback?project=p');
  });

  it('PAN-8036: Merge is a Work tab after List, and keeps the shared parameters', () => {
    expect(WORK_VIEWS).toEqual(['board', 'list', 'merge', 'analytics', 'feedback']);
    expect(isWorkTab('awaiting-merge')).toBe(true);
    expect(normalizeLegacyWorkUrl('/awaiting-merge', '?issue=PAN-1')).toBe('/work/merge?issue=PAN-1');
    goTo('/work/list?project=a&q=fix&show=canceled');
    expect(workUrlForTab('awaiting-merge')).toBe('/work/merge?project=a&q=fix&show=canceled');
    rememberWorkUrl('/work/merge?q=x');
    expect(lastWorkTab()).toBe('awaiting-merge');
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

    it('PAN-8035: changes one filter, keeps the others and re-renders the reader', () => {
      goTo('/work/list?project=a&phase=ready&issue=PAN-1');
      const { result } = renderHook(() => useWorkFilters());
      expect(result.current).toEqual({ ...NO_WORK_FILTERS, phase: 'not-started', ready: true });
      act(() => setWorkFilter({ filters: { sort: 'open' } }));
      expect(result.current).toEqual({ ...NO_WORK_FILTERS, phase: 'not-started', ready: true, sort: 'open' });
      expect(window.location.search).toBe('?project=a&issue=PAN-1&phase=not-started&ready=1&sort=open');
      expect(sessionStorage.getItem(LAST_WORK_URL_KEY)).toBe('/work/list?project=a&issue=PAN-1&phase=not-started&ready=1&sort=open');
    });

    it('PAN-8035: clearWorkFilters takes the project, the search and every filter away and keeps the open issue', () => {
      goTo('/work/list?project=a&q=fix&show=canceled&phase=done&blocked=1&closedOut=1&done=all&sort=open&group=label&issue=PAN-1');
      clearWorkFilters();
      expect(`${window.location.pathname}${window.location.search}`).toBe('/work/list?issue=PAN-1');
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

  it('workHrefWith keeps the filters and the spend list, and leaves out the drawer (PAN-7871, PAN-8035)', () => {
    const search = '?issue=PAN-1&tab=conversation&agent=agent-pan-1&spend=FLYWHEEL&q=fix&project=a&phase=review';
    expect(workHrefWith(search, {})).toBe('/work/analytics?project=a&q=fix&phase=review&spend=FLYWHEEL');
    expect(workHrefWith(search, { spend: null })).toBe('/work/analytics?project=a&q=fix&phase=review');
    expect(workHrefWith('', { issue: 'PAN-2' })).toBe('/work/analytics?issue=PAN-2');
  });
});
