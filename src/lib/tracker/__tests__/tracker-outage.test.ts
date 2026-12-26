import { Effect, Exit } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostReachability, OPEN_AFTER, resetBreakersForTests } from '../../network/breaker.js';
import { resetDataModeForTests, setDataModeState } from '../../network/data-mode.js';
import { resetNetworkCallsForTests, withNetworkLane } from '../../network/network-call.js';
import type { Issue } from '../interface.js';
import type { JiraCredentials } from '../jira-config.js';
import { JiraTracker } from '../jira.js';
import { isLinearMutation } from '../linear-client.js';
import { LinearTracker } from '../linear.js';
import { trackerGaveNoAnswer } from '../missing-answer.js';
import { RallyTracker } from '../rally.js';

const request = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const offline = () => Promise.reject(new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) }));

const trackers = [
  { name: 'Linear', host: 'api.linear.app', id: 'MIN-1', make: () => new LinearTracker('key') },
  { name: 'Rally', host: 'rally1.rallydev.com', id: 'US1', make: () => new RallyTracker({ apiKey: 'key' }) },
  { name: 'Jira', host: 'example.atlassian.net', id: 'PROJ-1', make: () => new JiraTracker({ projectKey: 'PROJ', credentials: { kind: 'token', site: 'https://example.atlassian.net', email: 'a@b.c', token: 't' } as JiraCredentials }) },
];

type Reader = { getIssue: (id: string) => Effect.Effect<Issue, unknown> };

async function failure(tracker: Reader, id: string): Promise<{ _tag?: string }> {
  const exit = await Effect.runPromiseExit(Effect.flip(tracker.getIssue(id)));
  if (Exit.isFailure(exit)) throw new Error('the read succeeded');
  return exit.value as { _tag?: string };
}

beforeEach(() => {
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  resetDataModeForTests();
  request.mockReset();
  vi.stubGlobal('fetch', request);
});
afterEach(() => vi.unstubAllGlobals());

describe.each(trackers)('$name', ({ host, id, make }) => {
  it('an outage is no answer, never "not found", and stops background questions', async () => {
    request.mockImplementation(offline);
    const tracker = make() as Reader;
    for (let ask = 0; ask < 20; ask += 1) {
      const error = await failure(tracker, id);
      expect(error._tag).not.toBe('IssueNotFoundError');
      expect(trackerGaveNoAnswer(error)).toBe(true);
    }
    expect(request).toHaveBeenCalledTimes(OPEN_AFTER);
    expect(hostReachability(host)).toBe('offline');
  });

  it('is not asked in low-data mode, unless a person asks', async () => {
    setDataModeState({ setting: 'low', low: true, reason: 'set in the config' });
    request.mockImplementation(offline);
    expect(trackerGaveNoAnswer(await failure(make() as Reader, id))).toBe(true);
    expect(request).not.toHaveBeenCalled();
    await withNetworkLane('foreground', () => failure(make() as Reader, id));
    expect(request).toHaveBeenCalledOnce();
  });
});

describe('a real "not found"', () => {
  it('Linear says it with a GraphQL error', async () => {
    request.mockResolvedValue(json({ errors: [{ message: 'Entity not found: Issue', extensions: { type: 'invalid input' } }], data: null }));
    expect((await failure(new LinearTracker('key') as Reader, 'MIN-1'))._tag).toBe('IssueNotFoundError');
    expect(hostReachability('api.linear.app')).toBe('online');
  });

  it('Linear: another GraphQL error says nothing about the issue', async () => {
    request.mockResolvedValue(json({ errors: [{ message: 'Rate limit exceeded' }], data: null }, 400));
    expect((await failure(new LinearTracker('key') as Reader, 'MIN-1'))._tag).toBe('LinearApiError');
  });

  it('Rally says it with an empty result, and a server error is not one', async () => {
    const tracker = new RallyTracker({ apiKey: 'key' }) as Reader;
    request.mockResolvedValueOnce(json({ QueryResult: { Errors: [], Warnings: [], TotalResultCount: 0, Results: [] } }));
    expect((await failure(tracker, 'US1'))._tag).toBe('IssueNotFoundError');
    request.mockResolvedValueOnce(json({}, 503));
    expect((await failure(tracker, 'US1'))._tag).toBe('TrackerError');
  });
});

it('a Linear change goes out in low-data mode', () => {
  expect(isLinearMutation('mutation X { a }')).toBe(true);
  expect(isLinearMutation('query X { a }')).toBe(false);
  expect(isLinearMutation({ definitions: [{ operation: 'mutation' }] })).toBe(true);
});
