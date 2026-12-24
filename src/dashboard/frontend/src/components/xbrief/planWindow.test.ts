// PAN-7200: the address of a plan window, which is untrusted input.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validate } from '../../../../../../packages/xbrief/model.mjs';
import type { PlanPlace } from './document/DocumentViewer.jsx';
import type { XBriefDocument } from './types';
import { decodePlace, decodeTarget, encodePlace, livePlan, openPlanWindow, PLAN_WINDOW_FEATURES, windowPlace } from './planWindow';

const toastMock = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastMock }));

const place: PlanPlace = { page: 'item', path: ['plan', 'items', '1', 'subItems', '0'], zoom: 0.72 };

beforeEach(() => toastMock.error.mockReset());
afterEach(() => {
  vi.restoreAllMocks();
  window.history.pushState({}, '', '/');
});

describe('decodeTarget', () => {
  it('reads back every kind of target', () => {
    for (const target of [
      { file: '/home/me/a plan.json' },
      { file: 'C:\\plans\\a.json' },
      { issue: 'PAN-7200', view: 'live' },
      { issue: 'PAN-7200', view: 'copy' },
    ]) {
      expect(decodeTarget(JSON.stringify(target))).toEqual(target);
    }
  });

  it.each([
    ['nothing', null],
    ['text that is not JSON', '{'],
    ['a list', '["/a.json"]'],
    ['an empty object', '{}'],
    ['a relative path', JSON.stringify({ file: '../secret.json' })],
    ['a path of 5,000 characters', JSON.stringify({ file: '/' + 'a'.repeat(4999) })],
    ['a path that is no string', JSON.stringify({ file: ['/a.json'] })],
    ['two kinds at once', JSON.stringify({ file: '/a.json', issue: 'PAN-1', view: 'live' })],
    ['an issue id with a slash', JSON.stringify({ issue: 'PAN-1/../x', view: 'live' })],
    ['an issue without a view', JSON.stringify({ issue: 'PAN-1' })],
    ['an unknown view', JSON.stringify({ issue: 'PAN-1', view: 'edit' })],
  ])('refuses %s', (_name, raw) => {
    expect(decodeTarget(raw)).toBeNull();
  });
});

describe('decodePlace', () => {
  it('reads back a place', () => {
    expect(decodePlace(encodePlace(place))).toEqual(place);
    const map: PlanPlace = { page: 'map', path: ['plan', 'items', '0'], zoom: 'fit' };
    expect(decodePlace(encodePlace(map))).toEqual(map);
  });

  it('turns a zoom that is no number into fit', () => {
    expect(decodePlace(JSON.stringify({ ...place, zoom: 'huge' }))?.zoom).toBe('fit');
    expect(decodePlace('{"page":"map","path":["plan","items","0"],"zoom":1e999}')?.zoom).toBe('fit');
  });

  it.each([
    ['nothing', null],
    ['an unknown page', { ...place, page: 'source' }],
    ['no path', { page: 'item', zoom: 'fit' }],
    ['a path into the prototype', { ...place, path: ['plan', '__proto__', '0'] }],
    ['an index that is no number', { ...place, path: ['plan', 'items', 'constructor'] }],
    ['a half pair', { ...place, path: ['plan', 'items', '0', 'items'] }],
    ['a path that starts elsewhere', { ...place, path: ['xBRIEFInfo', 'items', '0'] }],
    ['a path of 23 parts', { ...place, path: ['plan', ...Array.from({ length: 11 }, () => ['items', '0']).flat()] }],
  ])('refuses %s', (_name, value) => {
    expect(decodePlace(value === null ? null : JSON.stringify(value))).toBeUndefined();
  });
});

describe('livePlan', () => {
  // As GET /api/workspaces/<id>/plan answers: live statuses, and a key beside the plan.
  const merged = {
    xBRIEFInfo: { version: '0.8', created: '2026-12-24T00:00:00Z' },
    status: 'active',
    plan: {
      id: 'pan-1',
      title: 'Plan',
      status: 'running',
      items: [
        {
          id: 'a',
          title: 'A',
          status: 'in_progress',
          items: [
            { id: 'a1', title: 'A1', status: 'planned', items: [{ id: 'a2', title: 'A2', status: 'in_progress' }] },
          ],
        },
        { id: 'b', title: 'B', status: 'planned' },
        { id: 'c', title: 'C', status: 'completed' },
      ],
      edges: [{ from: 'a', to: 'b', type: 'blocks' }],
    },
  } as unknown as XBriefDocument;

  it('turns the merged plan into one the xBRIEF model accepts', () => {
    const before = JSON.stringify(merged);
    expect(() => validate(merged)).toThrow();
    const live = livePlan(merged) as unknown as { plan: { items: Array<Record<string, any>> } };
    expect(() => validate(live)).not.toThrow();
    const [a, b, c] = live.plan.items;
    expect([a!.status, a!.items[0].status, a!.items[0].items[0].status]).toEqual(['running', 'pending', 'running']);
    expect([b!.status, c!.status]).toEqual(['pending', 'completed']);
    expect(Object.keys(live)).toEqual(['xBRIEFInfo', 'plan']);
    expect(JSON.stringify(merged)).toBe(before);
  });

  it('converts the children of a 0.5 plan and keeps its header', () => {
    const legacy = {
      vBRIEFInfo: { version: '0.5' },
      plan: { title: 'Old', status: 'running', items: [{ title: 'A', status: 'planned', subItems: [{ title: 'B', status: 'in_progress' }] }] },
    } as unknown as XBriefDocument;
    const live = livePlan(legacy) as unknown as Record<string, any>;
    expect(live.vBRIEFInfo).toEqual({ version: '0.5' });
    expect(live.plan.items[0].subItems[0].status).toBe('running');
    expect(() => validate(live)).not.toThrow();
  });
});

describe('windowPlace', () => {
  it('reads the place of a pane window only', () => {
    const query = '?' + new URLSearchParams({ place: encodePlace(place) }).toString();
    window.history.pushState({}, '', '/popout/pane' + query);
    expect(windowPlace()).toEqual(place);
    window.history.pushState({}, '', '/board' + query);
    expect(windowPlace()).toBeUndefined();
  });
});

describe('openPlanWindow', () => {
  it('opens the pane window with the plan and the place', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue({} as Window);
    expect(openPlanWindow({ file: '/home/me/a plan.json' }, place)).toBe(true);
    const [address, name, features] = open.mock.calls[0]!;
    const url = new URL(String(address), 'http://localhost');
    expect(url.pathname).toBe('/popout/pane');
    expect(decodeTarget(url.searchParams.get('plan'))).toEqual({ file: '/home/me/a plan.json' });
    expect(decodePlace(url.searchParams.get('place'))).toEqual(place);
    expect([name, features]).toEqual(['_blank', PLAN_WINDOW_FEATURES]);
  });

  it('opens nothing over unsaved edits, and says what to do', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue({} as Window);
    expect(openPlanWindow({ file: '/a.json' }, place, 'Save a.json first.')).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(toastMock.error).toHaveBeenCalledWith('Save a.json first.');
  });

  it('says when the browser blocked the window', () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    expect(openPlanWindow({ file: '/a.json' })).toBe(false);
    expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining('blocked'));
  });
});
