import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Cause, Effect, Exit } from 'effect';

import { IssueNotFoundError } from '../interface.js';
import { exactFormattedIdRows, rallyObjectId, rallyPlainText, rallyRefPath } from '../rally-artifact.js';
import { RallyTracker } from '../rally.js';

const mockQuery = vi.fn();
const mockCreate = vi.fn();
const mockUpdate = vi.fn();

vi.mock('../rally-api.js', () => ({
  RallyRestApi: vi.fn().mockImplementation(function () {
    return { query: mockQuery, create: mockCreate, update: mockUpdate, server: 'https://rally1.rallydev.com' };
  }),
}));

const defect = {
  ObjectID: 900100,
  FormattedID: 'DE100',
  Name: 'A defect',
  State: 'Open',
  _type: 'Defect',
  _ref: 'https://rally1.rallydev.com/slm/webservice/v2.0/defect/900100',
};
const story = {
  ObjectID: 500100,
  FormattedID: 'US100',
  Name: 'A story',
  ScheduleState: 'Defined',
  _type: 'HierarchicalRequirement',
  _ref: 'https://rally1.rallydev.com/slm/webservice/v2.0/hierarchicalrequirement/500100',
};

function answer(rows: unknown[]) {
  return Effect.succeed({ QueryResult: { Results: rows, TotalResultCount: rows.length, Errors: [], Warnings: [] } });
}

async function failureOf<A, E>(effect: Effect.Effect<A, E>): Promise<unknown> {
  const exit = await Effect.runPromise(Effect.exit(effect));
  if (Exit.isSuccess(exit)) throw new Error('expected the effect to fail');
  return Cause.squash(exit.cause);
}

describe('exact Rally FormattedID match (PAN-6509 WI-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreate.mockReturnValue(Effect.succeed({ CreateResult: { Object: { ObjectID: 777 }, Errors: [], Warnings: [] } }));
    mockUpdate.mockReturnValue(Effect.succeed({ OperationResult: { Object: {}, Errors: [], Warnings: [] } }));
  });

  it('getIssue and addComment pick US100 when the query answers DE100 first', async () => {
    mockQuery.mockReturnValue(answer([defect, story]));
    const tracker = new RallyTracker({ apiKey: 'key', workspace: '/workspace/1' });

    const issue = await Effect.runPromise(tracker.getIssue('US100'));
    expect(issue.ref).toBe('US100');
    expect(issue.id).toBe('500100');

    await Effect.runPromise(tracker.addComment('US100', 'hello'));
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate.mock.calls[0]![0]).toMatchObject({ type: 'conversationpost', data: { Artifact: story._ref, Text: 'hello' } });
    // addComment must fetch FormattedID, or the exact filter drops every row.
    const commentQuery = mockQuery.mock.calls.at(-1)![0];
    expect(commentQuery.fetch).toContain('FormattedID');
  });

  it('updateIssue writes to US100, not to DE100 listed first', async () => {
    mockQuery.mockReturnValue(answer([defect, story]));
    const tracker = new RallyTracker({ apiKey: 'key' });
    await Effect.runPromise(tracker.updateIssue('US100', { title: 'Renamed' }));
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0]![0]).toMatchObject({ type: 'hierarchicalrequirement', ref: story._ref });
  });

  it('with only DE100 in the answer, US100 is not found and nothing is written', async () => {
    mockQuery.mockReturnValue(answer([defect]));
    const tracker = new RallyTracker({ apiKey: 'key' });

    expect(await failureOf(tracker.getIssue('US100'))).toBeInstanceOf(IssueNotFoundError);
    expect(await failureOf(tracker.updateIssue('US100', { state: 'closed' }))).toBeInstanceOf(IssueNotFoundError);
    const commentFailure = await failureOf(tracker.addComment('US100', 'hello'));
    expect(commentFailure).toMatchObject({ _tag: 'TrackerError', operation: 'addComment' });

    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('exactFormattedIdRows ignores case and drops rows without a FormattedID', () => {
    expect(exactFormattedIdRows([defect, story, null, { ObjectID: 1 }], 'us100')).toEqual([story]);
    expect(exactFormattedIdRows([defect], 'US100')).toEqual([]);
  });
});

describe('rallyRefPath and rallyObjectId (PAN-6509 WI-1)', () => {
  it('reads the artifact ref path from a full URL, a relative ref and a portfolio item', () => {
    expect(rallyRefPath('https://rally1.rallydev.com/slm/webservice/v2.0/hierarchicalrequirement/123')).toBe('/hierarchicalrequirement/123');
    expect(rallyRefPath('/HierarchicalRequirement/123')).toBe('/hierarchicalrequirement/123');
    expect(rallyRefPath('https://rally1.rallydev.com/slm/webservice/v2.0/portfolioitem/feature/123')).toBe('/portfolioitem/feature/123');
    expect(rallyRefPath('/portfolioitem/feature/123')).toBe('/portfolioitem/feature/123');
    expect(rallyRefPath('/defect/456?fetch=true')).toBe('/defect/456');
  });

  it('returns null for a value with no ObjectID', () => {
    expect(rallyRefPath('https://rally1.rallydev.com/slm/webservice/v2.0/hierarchicalrequirement')).toBeNull();
    expect(rallyRefPath('/hierarchicalrequirement/abc')).toBeNull();
    expect(rallyRefPath('')).toBeNull();
    expect(rallyRefPath(undefined)).toBeNull();
    expect(rallyRefPath(123)).toBeNull();
  });

  it('reads the trailing ObjectID of a ref, a project setting or a bare number', () => {
    expect(rallyObjectId('https://rally1.rallydev.com/slm/webservice/v2.0/user/501')).toBe('501');
    expect(rallyObjectId('/project/67890')).toBe('67890');
    expect(rallyObjectId('67890')).toBe('67890');
    expect(rallyObjectId(67890)).toBe('67890');
    expect(rallyObjectId('/project/abc')).toBeNull();
    expect(rallyObjectId(1.5)).toBeNull();
    expect(rallyObjectId(null)).toBeNull();
  });
});

describe('rallyPlainText (PAN-6509 WI-1)', () => {
  it('turns post HTML into the command text', () => {
    expect(rallyPlainText('<p>@overdeck&nbsp;start</p>')).toBe('@overdeck start');
  });

  it('keeps line breaks, decodes entities and leaves encoded tags as text', () => {
    expect(rallyPlainText('<div>one<br/>two</div><p>a &amp; b &#60;c&#x3E; &quot;d&quot; &#39;e&#39;</p>')).toBe(
      'one\ntwo\na & b <c> "d" \'e\'',
    );
    expect(rallyPlainText('&lt;b&gt;bold&lt;/b&gt;')).toBe('<b>bold</b>');
    expect(rallyPlainText(null)).toBe('');
  });
});
