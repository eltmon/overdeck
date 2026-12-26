/**
 * PAN-6395 WI-11: `pan backlog next` prints the dashboard's selection.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ exitCli: vi.fn() }));

vi.mock('../../exit.js', () => ({ exitCli: mocks.exitCli }));
vi.mock('../../../lib/config.js', () => ({ getDashboardApiUrl: () => 'http://localhost:3011' }));

import { backlogNextCommand } from '../backlog-next.js';

const BODY = {
  root: '/repo',
  sequence: 'ok',
  sequenceError: null,
  book: null,
  slots: 2,
  inFlight: 1,
  start: [{ issue: 'PAN-1', rank: 3, size: 'M', source: 'backlog', title: 'Title of PAN-1' }],
  waiting: [
    { issue: 'PAN-2', reason: { kind: 'blocked-by', blockers: ['PAN-1'] }, sentence: 'Not startable yet: PAN-1 must land first.', title: '' },
    { issue: 'PAN-5', reason: { kind: 'no-slot' }, sentence: 'Not startable yet: every agent slot is in use.', title: '' },
  ],
};

function respond(body: unknown, status = 200): typeof fetch {
  return vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

let out: string[];
let err: string[];

beforeEach(() => {
  out = [];
  err = [];
  mocks.exitCli.mockReset();
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { err.push(args.join(' ')); });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pan backlog next', () => {
  it('prints the start block and the waiting block', async () => {
    const fetchImpl = respond(BODY);
    await backlogNextCommand({ slots: '2', project: 'overdeck' }, { fetchImpl });

    expect(String((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0])).toBe('http://localhost:3011/api/backlog/next?slots=2&project=overdeck');
    const text = out.join('\n');
    expect(text.split('\n')).toEqual([
      'Start now (1 of 2 slots):',
      '  PAN-1  rank 3   M   Title of PAN-1',
      'Waiting (2):',
      '  PAN-2  Not startable yet: PAN-1 must land first.',
      '  PAN-5  Not startable yet: every agent slot is in use.',
    ]);
    expect(mocks.exitCli).not.toHaveBeenCalled();
  });

  it('says nothing can start when start is empty', async () => {
    await backlogNextCommand({}, { fetchImpl: respond({ ...BODY, start: [], waiting: [] }) });
    expect(out.join('\n')).toBe('Nothing can start now.');
  });

  it('notes an unreadable sequence first', async () => {
    await backlogNextCommand({}, { fetchImpl: respond({ ...BODY, sequence: 'invalid', sequenceError: 'bad json', waiting: [] }) });
    expect(out.join('\n').split('\n')[0]).toBe('The backlog sequence could not be read (bad json); only order-book items were considered.');
  });

  it('reports a dashboard that is down and exits 1', async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    await backlogNextCommand({}, { fetchImpl });
    expect(err).toEqual(['The dashboard is not running; start it with `pan up`.']);
    expect(mocks.exitCli).toHaveBeenCalledWith(1);
  });

  it('reports an HTTP error and exits 1', async () => {
    await backlogNextCommand({ project: 'nope' }, { fetchImpl: respond({ error: 'Project nope is not registered.' }, 404) });
    expect(err).toEqual(['Could not read the backlog selection: HTTP 404 Project nope is not registered.']);
    expect(mocks.exitCli).toHaveBeenCalledWith(1);
  });

  it('fails on a success response whose body is not a selection', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"truncated', { status: 200 })) as unknown as typeof fetch;
    await backlogNextCommand({ json: true }, { fetchImpl });
    expect(out).toEqual([]);
    expect(err).toEqual(['Could not read the backlog selection: the dashboard sent a body that is not a selection.']);
    expect(mocks.exitCli).toHaveBeenCalledWith(1);
  });

  it('prints the body as JSON with --json', async () => {
    await backlogNextCommand({ json: true }, { fetchImpl: respond(BODY) });
    expect(JSON.parse(out.join('\n'))).toEqual(BODY);
  });
});
