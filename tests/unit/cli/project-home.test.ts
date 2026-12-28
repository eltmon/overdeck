/** PAN-7807: `pan project home` over a dashboard double. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DashboardUnreachableError } from '../../../src/cli/commands/dashboard-call.js';
import { runProjectHome } from '../../../src/cli/commands/project-home.js';

const SHARERS = [{ key: 'analytics', name: 'Analytics' }, { key: 'monolith', name: 'Monolith' }];
const missing = (id: string, suggestion: { key: string; reason: string } | null = null) => ({
  status: 'missing', sharers: SHARERS, suggestion, message: `${id} has no home project. The one text.`,
});

let out: string[];
let err: string[];
beforeEach(() => {
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { out.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { err.push(String(line)); });
});
afterEach(() => { vi.restoreAllMocks(); });

function dashboard(answers: { tickets?: Record<string, unknown>; results?: Record<string, unknown>; status?: number; book?: unknown }) {
  return vi.fn(async (path: string, init: { method: string; body?: unknown }) => {
    if (path.startsWith('/api/orders/')) return Response.json(answers.book);
    if (init.method === 'POST') return Response.json({ results: answers.results }, { status: answers.status ?? 200 });
    return Response.json({ shared: { ACME: SHARERS }, homes: {}, tickets: answers.tickets });
  });
}

describe('pan project home', () => {
  it('order-book-homes.ac4: saves both homes with one request and prints one line per ticket', async () => {
    const callDashboard = dashboard({ results: { 'ACME-1': { saved: true, home: 'analytics' }, 'ACME-3': { saved: true, home: 'monolith' } } });

    expect(await runProjectHome(['acme-1=analytics', 'ACME-3=monolith'], {}, { callDashboard })).toBe(0);

    expect(callDashboard).toHaveBeenCalledOnce();
    expect(callDashboard).toHaveBeenCalledWith('/api/issue-homes', expect.objectContaining({
      method: 'POST', body: { homes: { 'ACME-1': 'analytics', 'ACME-3': 'monolith' } },
    }));
    expect(out).toEqual(['✓ ACME-1 has the home project analytics', '✓ ACME-3 has the home project monolith']);
  });

  it.each([200, 409])('order-book-homes.ac4: exits 1 when a ticket was refused (HTTP %i)', async (status) => {
    const callDashboard = dashboard({ status, results: { 'ACME-1': { saved: status === 200, home: 'analytics', error: 'no' }, 'ACME-3': { saved: false, error: 'ACME-3 cannot have it.' } } });
    expect(await runProjectHome(['ACME-1=analytics', 'ACME-3=monolith'], {}, { callDashboard })).toBe(1);
    expect(err).toContain('✗ ACME-3 cannot have it.');
  });

  it('lists the home, the sharers and the suggestion without saving', async () => {
    const callDashboard = dashboard({ tickets: {
      'ACME-1': { status: 'home', home: 'monolith' }, 'ACME-2': missing('ACME-2', { key: 'analytics', reason: 'analytics has a draft or a spec for it' }), 'ZZZ-1': { status: 'unclaimed' },
    } });

    expect(await runProjectHome(['ACME-1', 'ACME-2', 'ZZZ-1'], {}, { callDashboard })).toBe(0);

    expect(callDashboard.mock.calls.map(([path, init]) => [init.method, path])).toEqual([['GET', '/api/issue-homes?issues=ACME-1%2CACME-2%2CZZZ-1']]);
    expect(out).toEqual([
      'ACME-1  monolith',
      'ACME-2  no home project; shared by analytics and monolith; suggested: analytics (analytics has a draft or a spec for it)',
      'ZZZ-1  belongs to no registered project',
    ]);
  });

  it('--book takes the homeless tickets of the book, and --suggested saves only the suggestions', async () => {
    const callDashboard = dashboard({
      book: { validation: { blocks: [{ code: 'home-missing', issue: 'ACME-1', issues: ['ACME-1', 'ACME-2'], message: '' }, { code: 'missing-prd', issue: 'ACME-9', message: '' }], warns: [] } },
      tickets: { 'ACME-1': missing('ACME-1', { key: 'monolith', reason: 'the ticket has the label monolith' }), 'ACME-2': missing('ACME-2') },
      results: { 'ACME-1': { saved: true, home: 'monolith' } },
    });

    expect(await runProjectHome([], { book: 'b1', project: 'plans', suggested: true }, { callDashboard })).toBe(0);

    expect(callDashboard.mock.calls[0]![0]).toBe('/api/orders/b1?project=plans');
    expect(callDashboard.mock.calls.at(-1)![1]).toMatchObject({ method: 'POST', body: { homes: { 'ACME-1': 'monolith' } } });
    expect(out).toEqual(['✓ ACME-1 has the home project monolith', 'ACME-2  no home project; shared by analytics and monolith; no suggestion']);
  });

  it('--json prints one document', async () => {
    const callDashboard = dashboard({ tickets: { 'ACME-2': missing('ACME-2') }, results: { 'ACME-1': { saved: true, home: 'monolith' } } });
    expect(await runProjectHome(['ACME-1=monolith', 'ACME-2'], { json: true }, { callDashboard })).toBe(0);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({ tickets: { 'ACME-2': missing('ACME-2') }, results: { 'ACME-1': { saved: true, home: 'monolith' } } });
  });

  it.each([
    [[], {}, 'Name a ticket'],
    [['ACME-1='], {}, 'ACME-1='],
    [['ACME-1=a', 'acme-1=b'], {}, 'ACME-1 is named twice'],
  ])('refuses %j without a request', async (args, options, text) => {
    const callDashboard = dashboard({});
    expect(await runProjectHome(args, options, { callDashboard })).toBe(1);
    expect(err.join('\n')).toContain(text);
    expect(callDashboard).not.toHaveBeenCalled();
  });

  it('says when the book asks for no home, and when the dashboard does not answer', async () => {
    expect(await runProjectHome([], { book: 'b1', project: 'plans' }, { callDashboard: dashboard({ book: { validation: { blocks: [], warns: [] } } }) })).toBe(0);
    expect(out).toEqual(['Every open ticket of b1 has a home project.']);

    const callDashboard = vi.fn(async () => { throw new DashboardUnreachableError('refused'); });
    expect(await runProjectHome(['ACME-1'], {}, { callDashboard })).toBe(1);
    expect(err).toEqual(['The dashboard is not reachable. Start it with pan up, then retry.']);
  });
});
