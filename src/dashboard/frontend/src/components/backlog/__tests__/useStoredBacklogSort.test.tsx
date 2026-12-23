import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { backlogSortStorageKey, readStoredBacklogSort, useStoredBacklogSort } from '../useStoredBacklogSort';
import { DEFAULT_BACKLOG_SORT } from '../backlogTableSort';

afterEach(() => {
  localStorage.clear();
});

describe('backlogSortStorageKey', () => {
  it('uses the project key, or "default" for null', () => {
    expect(backlogSortStorageKey('overdeck')).toBe('overdeck.backlog.sort:overdeck');
    expect(backlogSortStorageKey(null)).toBe('overdeck.backlog.sort:default');
  });
});

describe('readStoredBacklogSort', () => {
  it('returns the default for a null storage key', () => {
    expect(readStoredBacklogSort(null)).toEqual(DEFAULT_BACKLOG_SORT);
  });

  it('returns the default when nothing is stored', () => {
    expect(readStoredBacklogSort('overdeck.backlog.sort:overdeck')).toEqual(DEFAULT_BACKLOG_SORT);
  });

  it('returns a validly stored sort', () => {
    localStorage.setItem('overdeck.backlog.sort:overdeck', JSON.stringify({ key: 'issue', direction: 'desc' }));
    expect(readStoredBacklogSort('overdeck.backlog.sort:overdeck')).toEqual({ key: 'issue', direction: 'desc' });
  });

  it('falls back to the default for invalid JSON or an unknown key/direction', () => {
    localStorage.setItem('overdeck.backlog.sort:a', 'not json');
    expect(readStoredBacklogSort('overdeck.backlog.sort:a')).toEqual(DEFAULT_BACKLOG_SORT);
    localStorage.setItem('overdeck.backlog.sort:b', JSON.stringify({ key: 'bogus', direction: 'asc' }));
    expect(readStoredBacklogSort('overdeck.backlog.sort:b')).toEqual(DEFAULT_BACKLOG_SORT);
  });
});

describe('useStoredBacklogSort', () => {
  it('returns the default and writes nothing for an undefined project key', () => {
    const { result } = renderHook(() => useStoredBacklogSort(undefined));
    expect(result.current[0]).toEqual(DEFAULT_BACKLOG_SORT);
    act(() => result.current[1]({ key: 'score', direction: 'desc' }));
    expect(localStorage.length).toBe(0);
  });

  it('reads a stored sort for the given project key', () => {
    localStorage.setItem('overdeck.backlog.sort:overdeck', JSON.stringify({ key: 'issue', direction: 'desc' }));
    const { result } = renderHook(() => useStoredBacklogSort('overdeck'));
    expect(result.current[0]).toEqual({ key: 'issue', direction: 'desc' });
  });

  it('setSort writes JSON under the project key', () => {
    const { result } = renderHook(() => useStoredBacklogSort('overdeck'));
    act(() => result.current[1]({ key: 'title', direction: 'asc' }));
    expect(result.current[0]).toEqual({ key: 'title', direction: 'asc' });
    expect(JSON.parse(localStorage.getItem('overdeck.backlog.sort:overdeck') ?? '')).toEqual({ key: 'title', direction: 'asc' });
  });

  it('keeps separate values for two project keys', () => {
    const { result: a } = renderHook(() => useStoredBacklogSort('overdeck'));
    act(() => a.current[1]({ key: 'issue', direction: 'desc' }));
    const { result: b } = renderHook(() => useStoredBacklogSort('other'));
    expect(b.current[0]).toEqual(DEFAULT_BACKLOG_SORT);
    act(() => b.current[1]({ key: 'score', direction: 'desc' }));
    expect(JSON.parse(localStorage.getItem('overdeck.backlog.sort:overdeck') ?? '')).toEqual({ key: 'issue', direction: 'desc' });
    expect(JSON.parse(localStorage.getItem('overdeck.backlog.sort:other') ?? '')).toEqual({ key: 'score', direction: 'desc' });
  });

  it('uses "overdeck.backlog.sort:default" for a null project key', () => {
    const { result } = renderHook(() => useStoredBacklogSort(null));
    act(() => result.current[1]({ key: 'issue', direction: 'asc' }));
    expect(localStorage.getItem('overdeck.backlog.sort:default')).not.toBeNull();
  });

  it('falls back to the default sort for invalid stored JSON', () => {
    localStorage.setItem('overdeck.backlog.sort:overdeck', 'not json');
    const { result } = renderHook(() => useStoredBacklogSort('overdeck'));
    expect(result.current[0]).toEqual(DEFAULT_BACKLOG_SORT);
  });
});
