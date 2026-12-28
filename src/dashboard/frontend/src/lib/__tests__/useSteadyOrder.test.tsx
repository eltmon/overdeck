import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { ProjectSection } from '../projectOrder';
import { useSteadyOrder } from '../useSteadyOrder';

interface Row { key: string; label?: string }
/** 'starred: a b' */
const sections = (...lines: string[]): ProjectSection<Row>[] => lines.map((line) => {
  const [id, keys] = line.split(': ');
  return { id: id as ProjectSection<Row>['id'], owner: null, projects: keys!.split(' ').map((key) => ({ key })) };
});
const lines = (shown: ProjectSection<Row>[]) => shown.map((s) => `${s.id}: ${s.projects.map((p) => p.key).join(' ')}`);

function start(first: ProjectSection<Row>[], held = true, resetKey = '') {
  const { result, rerender } = renderHook((props: { now: ProjectSection<Row>[]; held: boolean; resetKey: string }) => (
    useSteadyOrder(props.now, props)
  ), { initialProps: { now: first, held, resetKey } });
  return { shown: () => lines(result.current), rows: () => result.current.flatMap((s) => s.projects), next: (now: ProjectSection<Row>[], h = true, r = '') => rerender({ now, held: h, resetKey: r }) };
}

describe('useSteadyOrder', () => {
  it('holds the places while held, and follows again after', () => {
    const list = start(sections('starred: a', 'owner: b c'));
    list.next(sections('starred: a c', 'owner: b'));
    expect(list.shown()).toEqual(['starred: a', 'owner: b c']);
    list.next(sections('starred: a c', 'owner: b'), false);
    expect(list.shown()).toEqual(['starred: a c', 'owner: b']);
  });

  it('holds the last order it showed, not the one it started with', () => {
    const list = start(sections('owner: a b'), false);
    list.next(sections('owner: b a'), false);
    list.next(sections('owner: a b'));
    expect(list.shown()).toEqual(['owner: b a']);
  });

  it('takes the order of now for a new reset key', () => {
    const list = start(sections('owner: a b'));
    list.next(sections('owner: b a'), true, 'text');
    expect(list.shown()).toEqual(['owner: b a']);
    list.next(sections('owner: a b'), true, 'text');
    expect(list.shown()).toEqual(['owner: b a']);
  });

  it('puts new projects at the end, one after another, and drops removed ones', () => {
    const list = start(sections('starred: a', 'owner: b c'));
    list.next(sections('starred: new a', 'owner: b c'));
    list.next(sections('starred: newer new a', 'owner: c'));
    expect(list.shown()).toEqual(['starred: a', 'owner: c new newer']);
    list.next(sections('owner: c'));
    expect(list.shown()).toEqual(['owner: c']);
  });

  it('gives a project its old place when it comes back, and shows its newest data', () => {
    const list = start(sections('owner: a b c'));
    list.next(sections('owner: a c'));
    list.next([{ id: 'owner', owner: null, projects: [{ key: 'c' }, { key: 'b', label: 'new' }, { key: 'a' }] }]);
    expect(list.shown()).toEqual(['owner: a b c']);
    expect(list.rows()[1]!.label).toBe('new');
  });

  it('an empty list holds nothing', () => {
    const list = start([]);
    list.next(sections('starred: b', 'owner: a'));
    expect(list.shown()).toEqual(['starred: b', 'owner: a']);
  });
});
