/**
 * PAN-7813: what we rely on in `@linear/sdk`, checked against the real package
 * with a stubbed network. The other Linear tests replace the SDK, so none of them
 * would see a change of it.
 */
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LinearApiError } from '../../../../src/lib/errors.js';
import { resetBreakersForTests } from '../../../../src/lib/network/breaker.js';
import { IssueNotFoundError } from '../../../../src/lib/tracker/interface.js';
import { createLinearClient, LINEAR_GRAPHQL_URL } from '../../../../src/lib/tracker/linear-client.js';
import { LinearTracker } from '../../../../src/lib/tracker/linear.js';

const fetchStub = vi.fn<typeof fetch>();

function answer(body: unknown, status = 200): void {
  fetchStub.mockImplementation(async () => new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  }));
}

const NOT_FOUND = {
  errors: [{
    message: 'Entity not found: Issue',
    path: ['issue'],
    extensions: { type: 'invalid input', code: 'INPUT_ERROR', userError: true },
  }],
};

const RATE_LIMITED = {
  errors: [{
    message: 'Rate limit exceeded',
    extensions: { type: 'ratelimited', code: 'RATELIMITED', userError: true },
  }],
};

beforeEach(() => {
  fetchStub.mockReset();
  vi.stubGlobal('fetch', fetchStub);
  resetBreakersForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the real Linear SDK', () => {
  it('has the methods that we call', () => {
    const client = createLinearClient('lin_api_test') as unknown as Record<string, unknown>;

    for (const method of [
      'issue', 'issues', 'searchIssues', 'team', 'teams', 'issueLabels',
      'updateIssue', 'createIssue', 'createComment', 'createAttachment', 'createIssueLabel',
    ]) {
      expect(client[method], method).toBeTypeOf('function');
    }
  });

  it('reads an issue with one request that carries the API key', async () => {
    answer({
      data: {
        issue: {
          id: '11111111-1111-4111-8111-111111111111',
          identifier: 'MIN-1',
          title: 'First',
          description: 'Body',
          url: 'https://linear.app/team/issue/MIN-1',
          priority: 2,
          dueDate: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
          state: { type: 'started', name: 'In Progress' },
          assignee: { name: 'Ada' },
          labels: { nodes: [{ name: 'bug' }] },
        },
      },
    });

    const issue = await Effect.runPromise(new LinearTracker('lin_api_test').getIssue('MIN-1'));

    expect(issue).toMatchObject({
      ref: 'MIN-1',
      title: 'First',
      state: 'in_progress',
      assignee: 'Ada',
      labels: ['bug'],
      url: 'https://linear.app/team/issue/MIN-1',
    });
    expect(fetchStub).toHaveBeenCalledTimes(1);
    const [url, init] = fetchStub.mock.calls[0]!;
    expect(String(url)).toBe(LINEAR_GRAPHQL_URL);
    expect(new Headers(init?.headers).get('authorization')).toBe('lin_api_test');
  });

  it('says that an issue which Linear does not know is not found', async () => {
    answer(NOT_FOUND);

    const error = await Effect.runPromise(Effect.flip(new LinearTracker('lin_api_test').getIssue('MIN-1')));

    expect(error).toBeInstanceOf(IssueNotFoundError);
  });

  it('keeps a rate limit apart from a missing issue', async () => {
    answer(RATE_LIMITED, 400);

    const error = await Effect.runPromise(Effect.flip(new LinearTracker('lin_api_test').getIssue('MIN-1')));

    expect(error).toBeInstanceOf(LinearApiError);
    expect(error).not.toBeInstanceOf(IssueNotFoundError);
  });

  it('keeps the response on an error, by which the network door knows that Linear answered', async () => {
    answer(NOT_FOUND);

    await expect(createLinearClient('lin_api_test').issue('MIN-1'))
      .rejects.toMatchObject({ raw: { response: { status: 200 } } });
  });
});
