import { afterEach, describe, expect, it } from 'vitest';

import { isExperimentalTab } from '../lib/experimentalFeatures';
import type { Tab } from '../components/Header';
import { getTabFromPath, normalizeCurrentRoute } from './routes';

// PAN-6056 WI-22: /costs redirects to the Usage page's Cost view.

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('legacy redirects', () => {
  it('rewrites /costs to /usage?metric=cost and lands on the usage tab', () => {
    window.history.replaceState(null, '', '/costs');
    normalizeCurrentRoute();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/usage?metric=cost');
    expect(getTabFromPath()).toBe('usage');
  });

  it('leaves other paths alone', () => {
    window.history.replaceState(null, '', '/settings?x=1');
    normalizeCurrentRoute();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/settings?x=1');
  });

  // PAN-6510: Board, Pipeline, Loop and Metrics moved under /work/<view>.
  it('rewrites /board?x=1 to /work/board?x=1 on the kanban tab', () => {
    window.history.replaceState(null, '', '/board?x=1');
    expect(getTabFromPath()).toBe('kanban');
    normalizeCurrentRoute();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/work/board?x=1');
    expect(getTabFromPath()).toBe('kanban');
  });

  it('keeps the issue drawer parameters when rewriting /pipeline', () => {
    window.history.replaceState(null, '', '/pipeline?issue=PAN-1148&tab=overview');
    normalizeCurrentRoute();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/work/list?issue=PAN-1148&tab=overview');
    expect(getTabFromPath()).toBe('pipeline');
  });

  // PAN-8036: Awaiting Merge is the view Merge of Work.
  it('rewrites /awaiting-merge to /work/merge, with its query, and adds no history entry', () => {
    window.history.replaceState(null, '', '/awaiting-merge?issue=PAN-1148&tab=changes');
    const entries = window.history.length;
    expect(getTabFromPath()).toBe('awaiting-merge');
    normalizeCurrentRoute();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/work/merge?issue=PAN-1148&tab=changes');
    expect(window.history.length).toBe(entries);
    expect(getTabFromPath()).toBe('awaiting-merge');
  });

  it('resolves /metrics to the metrics tab and rewrites it to /work/analytics', () => {
    window.history.replaceState(null, '', '/metrics');
    expect(getTabFromPath()).toBe('metrics');
    normalizeCurrentRoute();
    expect(window.location.pathname).toBe('/work/analytics');
    expect(getTabFromPath()).toBe('metrics');
  });

  it('rewrites bare /work to /work/board', () => {
    window.history.replaceState(null, '', '/work');
    expect(getTabFromPath()).toBe('kanban');
    normalizeCurrentRoute();
    expect(window.location.pathname).toBe('/work/board');
  });

  // PAN-8029: the page of a ticket by its key is the issue with its gather panel open.
  it.each(['/workspace/ticket:abc-123', '/workspace/ticket%3AABC-123'])('rewrites %s to the issue, and adds no history entry', (address) => {
    window.history.replaceState(null, '', address);
    const entries = window.history.length;
    normalizeCurrentRoute();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/issues/ABC-123?tab=gather');
    expect(window.history.length).toBe(entries);
  });

  // PAN-8030: only its registry row says whether it is an issue's folder, so `WorkspaceRoute` sends it on.
  it('leaves the address of a workspace alone', () => {
    window.history.replaceState(null, '', '/workspace/ws-1?view=tools');
    normalizeCurrentRoute();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/workspace/ws-1?view=tools');
  });

  it('keeps Usage out of the experimental tabs', () => {
    expect(isExperimentalTab('usage')).toBe(false);
    expect(isExperimentalTab('costs' as Tab)).toBe(false);
  });
});

describe('the old address of Order books (PAN-8038)', () => {
  // The five addresses of configuration/order-books.mdx, and a book alone.
  it.each([
    '',
    '?project=overdeck',
    '?all=1',
    '?project=overdeck&book=release',
    '?all=1&project=overdeck&book=release',
    '?book=release',
  ])('rewrites /orders%s to /backlog/orders with the same query and hash', (query) => {
    window.history.replaceState(null, '', `/orders${query}#top`);
    expect(getTabFromPath()).toBe('orders');
    const entries = window.history.length;
    normalizeCurrentRoute();
    expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe(`/backlog/orders${query}#top`);
    expect(window.history.length).toBe(entries);
    expect(getTabFromPath()).toBe('orders');
  });
});
