import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { PICKUP_ORDER } from '../../list/backlogRows';
import { issueSortStorageKey, readStoredIssueSort, useStoredIssueSort } from '../useStoredIssueSort';

afterEach(() => localStorage.clear());

describe('useStoredIssueSort', () => {
  it('remembers the sort per project', () => {
    const { result, rerender } = renderHook(({ project }) => useStoredIssueSort(project), { initialProps: { project: 'one' as string | undefined } });
    act(() => result.current[1]({ key: 'id', desc: true }));
    expect(result.current[0]).toEqual({ key: 'id', desc: true });
    rerender({ project: 'two' });
    expect(result.current[0]).toEqual(PICKUP_ORDER);
    rerender({ project: 'one' });
    expect(result.current[0]).toEqual({ key: 'id', desc: true });
  });

  it('stores nothing before the project is known, and ignores a broken entry', () => {
    const { result } = renderHook(() => useStoredIssueSort(undefined));
    act(() => result.current[1]({ key: 'age', desc: false }));
    expect(localStorage.length).toBe(0);
    localStorage.setItem(issueSortStorageKey('one'), '{"key":"nope","desc":1}');
    expect(readStoredIssueSort('one')).toEqual(PICKUP_ORDER);
  });
});
