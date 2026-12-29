import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

import { RallyRestApi, type RallyQueryConfig } from '../rally-api.js';
import { RallyDiscussions } from '../rally-discussion.js';
import { RallyTracker } from '../rally.js';

const BASE = 'https://rally1.rallydev.com/slm/webservice/v2.0';
const WORKSPACE = '/workspace/12345';

type Answer = readonly unknown[] | ((config: RallyQueryConfig) => readonly unknown[]);

/** A fake RallyRestApi that answers each query by its type. */
function fakeApi(answers: Record<string, Answer>) {
  const query = vi.fn((config: RallyQueryConfig) => {
    const answer = answers[config.type];
    const rows = typeof answer === 'function' ? answer(config) : (answer ?? []);
    return Effect.succeed({ QueryResult: { Results: [...rows], TotalResultCount: rows.length, Errors: [], Warnings: [] } });
  });
  const create = vi.fn((_config: { type: string; data: unknown; fetch?: string[] }) =>
    Effect.succeed({ CreateResult: { Object: { ObjectID: 990001 }, Errors: [], Warnings: [] } }),
  );
  return { api: { query, create, update: vi.fn(), server: 'https://rally1.rallydev.com' }, query, create };
}

function client(api: ReturnType<typeof fakeApi>['api'], workspace: string | undefined = WORKSPACE): RallyDiscussions {
  return new RallyDiscussions(api as never, workspace);
}

const storyRow = {
  ObjectID: 123,
  FormattedID: 'US100',
  Project: { _ref: `${BASE}/project/67890` },
  _ref: `${BASE}/hierarchicalrequirement/123`,
};

describe('RallyDiscussions.listPosts (PAN-6509 WI-2)', () => {
  it('sends the CreationDate query and returns plain text, author ObjectID and artifact ref', async () => {
    const { api, query } = fakeApi({
      conversationpost: [
        {
          ObjectID: 900,
          Text: '<p>@overdeck&nbsp;start</p>',
          User: { _ref: `${BASE}/user/501` },
          CreationDate: '2026-12-15T10:00:00.000Z',
          Artifact: { _ref: `${BASE}/hierarchicalrequirement/123` },
        },
        { ObjectID: 901, Text: 'no date', CreationDate: 'not a date' },
        { Text: 'no id', CreationDate: '2026-12-15T10:00:00.000Z' },
        { ObjectID: 902, Text: 'anonymous', CreationDate: '2026-12-15T11:00:00.000Z' },
      ],
    });
    const since = Date.parse('2026-12-15T09:00:00.000Z');
    const posts = await Effect.runPromise(client(api).listPosts(since));

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]![0]).toEqual({
      type: 'conversationpost',
      query: '(CreationDate > "2026-12-15T09:00:00.000Z")',
      fetch: ['ObjectID', 'Text', 'User', 'CreationDate', 'Artifact'],
      order: 'CreationDate,ObjectID',
      limit: 200,
      workspace: WORKSPACE,
    });
    expect(posts).toEqual([
      {
        id: '900',
        text: '@overdeck start',
        createdAt: Date.parse('2026-12-15T10:00:00.000Z'),
        userId: '501',
        artifactRef: '/hierarchicalrequirement/123',
      },
      { id: '902', text: 'anonymous', createdAt: Date.parse('2026-12-15T11:00:00.000Z'), userId: null, artifactRef: null },
    ]);
  });
});

describe('RallyDiscussions.resolveArtifact (PAN-6509 WI-2)', () => {
  it('pins the artifact when the ObjectID and exact FormattedID lookups name the same object', async () => {
    const { api, query } = fakeApi({
      hierarchicalrequirement: [storyRow],
      artifact: [{ ObjectID: 777, FormattedID: 'DE100' }, { ObjectID: 123, FormattedID: 'US100' }],
    });
    const resolution = await Effect.runPromise(client(api).resolveArtifact(`${BASE}/hierarchicalrequirement/123`));

    expect(resolution).toEqual({
      ok: true,
      artifact: {
        objectId: '123',
        formattedId: 'US100',
        ref: '/hierarchicalrequirement/123',
        projectId: '67890',
        url: 'https://rally1.rallydev.com/#/detail/hierarchicalrequirement/123',
      },
    });
    expect(query.mock.calls.map((call) => call[0])).toEqual([
      { type: 'hierarchicalrequirement', query: '(ObjectID = 123)', fetch: ['ObjectID', 'FormattedID', 'Project', '_ref'], workspace: WORKSPACE },
      { type: 'artifact', query: '(FormattedID = "US100")', fetch: ['ObjectID', 'FormattedID'], workspace: WORKSPACE },
    ]);
  });

  it('resolves a portfolio item ref by its type path', async () => {
    const { api, query } = fakeApi({
      'portfolioitem/feature': [{ ObjectID: 55, FormattedID: 'F55', Project: { _ref: '/project/1' } }],
      artifact: [{ ObjectID: 55, FormattedID: 'F55' }],
    });
    const resolution = await Effect.runPromise(client(api).resolveArtifact('/portfolioitem/feature/55'));
    expect(resolution).toMatchObject({ ok: true, artifact: { ref: '/portfolioitem/feature/55', url: 'https://rally1.rallydev.com/#/detail/portfolioitem/feature/55' } });
    expect(query.mock.calls[0]![0].type).toBe('portfolioitem/feature');
  });

  it('returns not_found when Rally no longer returns the artifact, or it has no project', async () => {
    const deleted = fakeApi({ hierarchicalrequirement: [] });
    expect(await Effect.runPromise(client(deleted.api).resolveArtifact('/hierarchicalrequirement/123'))).toEqual({ ok: false, reason: 'not_found' });
    expect(deleted.query).toHaveBeenCalledTimes(1);

    const noProject = fakeApi({ hierarchicalrequirement: [{ ObjectID: 123, FormattedID: 'US100' }] });
    expect(await Effect.runPromise(client(noProject.api).resolveArtifact('/hierarchicalrequirement/123'))).toEqual({ ok: false, reason: 'not_found' });

    const notAnArtifact = fakeApi({});
    expect(await Effect.runPromise(client(notAnArtifact.api).resolveArtifact('nonsense'))).toEqual({ ok: false, reason: 'not_found' });
    expect(notAnArtifact.query).not.toHaveBeenCalled();

    const goneByFormattedId = fakeApi({ hierarchicalrequirement: [storyRow], artifact: [{ ObjectID: 777, FormattedID: 'DE100' }] });
    expect(await Effect.runPromise(client(goneByFormattedId.api).resolveArtifact('/hierarchicalrequirement/123'))).toEqual({ ok: false, reason: 'not_found' });
  });

  it('returns ambiguous when the FormattedID matches two rows or another ObjectID', async () => {
    const twoRows = fakeApi({
      hierarchicalrequirement: [storyRow],
      artifact: [{ ObjectID: 123, FormattedID: 'US100' }, { ObjectID: 124, FormattedID: 'US100' }],
    });
    expect(await Effect.runPromise(client(twoRows.api).resolveArtifact('/hierarchicalrequirement/123'))).toEqual({ ok: false, reason: 'ambiguous' });

    const otherObject = fakeApi({ hierarchicalrequirement: [storyRow], artifact: [{ ObjectID: 999, FormattedID: 'US100' }] });
    expect(await Effect.runPromise(client(otherObject.api).resolveArtifact('/hierarchicalrequirement/123'))).toEqual({ ok: false, reason: 'ambiguous' });
  });
});

describe('RallyDiscussions.projectWithin (PAN-6509 WI-2)', () => {
  /** Projects keyed by ObjectID with their parent's ObjectID. */
  function tree(parents: Record<string, string | null>) {
    return fakeApi({
      project: (config) => {
        const id = /\(ObjectID = (\d+)\)/.exec(config.query ?? '')?.[1];
        if (id === undefined || !(id in parents)) return [];
        const parent = parents[id];
        return [{ ObjectID: Number(id), Parent: parent === null ? null : { _ref: `${BASE}/project/${parent}` } }];
      },
    });
  }

  it('is true for the bound project itself without a query, and for a grandchild', async () => {
    const { api, query } = tree({ '3': '2', '2': '1', '1': null });
    expect(await Effect.runPromise(client(api).projectWithin('1', '1'))).toBe(true);
    expect(query).not.toHaveBeenCalled();
    expect(await Effect.runPromise(client(api).projectWithin('3', '1'))).toBe(true);
    expect(query.mock.calls.map((call) => call[0])).toEqual([
      { type: 'project', query: '(ObjectID = 3)', fetch: ['ObjectID', 'Parent'], workspace: WORKSPACE },
      { type: 'project', query: '(ObjectID = 2)', fetch: ['ObjectID', 'Parent'], workspace: WORKSPACE },
    ]);
  });

  it('is false for a sibling project and for a parent the key cannot see', async () => {
    const { api } = tree({ '1': null, '2': '1', '3': '1', '9': '8' });
    expect(await Effect.runPromise(client(api).projectWithin('3', '2'))).toBe(false);
    expect(await Effect.runPromise(client(api).projectWithin('9', '1'))).toBe(false);
  });

  it('is false after 20 parent levels', async () => {
    const parents: Record<string, string | null> = { '100': null };
    for (let id = 101; id <= 130; id += 1) parents[String(id)] = String(id - 1);
    const { api, query } = tree(parents);
    // 130 is 21 levels below 109 and 20 levels below 110.
    expect(await Effect.runPromise(client(api).projectWithin('130', '110'))).toBe(true);
    query.mockClear();
    expect(await Effect.runPromise(client(api).projectWithin('130', '109'))).toBe(false);
    expect(query).toHaveBeenCalledTimes(20);
  });
});

describe('RallyDiscussions.authorIsServerSet (PAN-6509 WI-2)', () => {
  function withUserAttribute(attributes: readonly unknown[], types: readonly unknown[] = [{ ObjectID: 4321, ElementName: 'ConversationPost' }]) {
    return fakeApi({ typedefinition: types, 'typedefinition/4321/Attributes': attributes });
  }

  it('is true only when the User attribute is ReadOnly true, and queries without a workspace', async () => {
    const { api, query } = withUserAttribute([{ ElementName: 'Text', ReadOnly: false }, { ElementName: 'User', ReadOnly: true }]);
    expect(await Effect.runPromise(client(api).authorIsServerSet())).toBe(true);
    expect(query.mock.calls.map((call) => call[0])).toEqual([
      { type: 'typedefinition', query: '(ElementName = "ConversationPost")', fetch: ['ObjectID', 'ElementName'] },
      { type: 'typedefinition/4321/Attributes', fetch: ['ElementName', 'ReadOnly'], limit: 200 },
    ]);
  });

  it('is false when User is writable, when the attribute is missing and when the type is missing', async () => {
    expect(await Effect.runPromise(client(withUserAttribute([{ ElementName: 'User', ReadOnly: false }]).api).authorIsServerSet())).toBe(false);
    expect(await Effect.runPromise(client(withUserAttribute([{ ElementName: 'User', ReadOnly: 'true' }]).api).authorIsServerSet())).toBe(false);
    expect(await Effect.runPromise(client(withUserAttribute([{ ElementName: 'Text', ReadOnly: true }]).api).authorIsServerSet())).toBe(false);
    const missingType = withUserAttribute([{ ElementName: 'User', ReadOnly: true }], []);
    expect(await Effect.runPromise(client(missingType.api).authorIsServerSet())).toBe(false);
    expect(missingType.query).toHaveBeenCalledTimes(1);
  });
});

describe('RallyDiscussions.currentUser (PAN-7892)', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** The real `RallyRestApi` over one answer of Rally. */
  function read(answer: unknown, status = 200) {
    const fetched = vi.fn(async (_url: string) => new Response(JSON.stringify(answer), { status }));
    vi.stubGlobal('fetch', fetched);
    return { fetched, user: () => Effect.runPromise(new RallyDiscussions(new RallyRestApi({ apiKey: 'k' }), WORKSPACE).currentUser()) };
  }

  it('returns the ObjectID of the user of the key', async () => {
    const { fetched, user } = read({ User: { _ref: `${BASE}/user/501`, ObjectID: 501 } });
    expect(await user()).toBe('501');
    expect(fetched.mock.calls[0]![0]).toBe(`${BASE}/user?fetch=ObjectID`);
  });

  it('gives null for an answer of another shape, and fails when Rally refuses the key', async () => {
    for (const answer of [{ QueryResult: { Results: [{ ObjectID: 501 }] } }, { User: {} }, { User: null }, [], null]) expect(await read(answer).user()).toBeNull();
    await expect(read({}, 401).user()).rejects.toThrow('Unauthorized');
  });
});

describe('RallyDiscussions.addPost (PAN-6509 WI-2)', () => {
  it('creates a conversationpost on the artifact ref and returns its ObjectID', async () => {
    const { api, create } = fakeApi({});
    const id = await Effect.runPromise(client(api).addPost('/hierarchicalrequirement/123', '<p>hello</p>'));
    expect(id).toBe('990001');
    expect(create).toHaveBeenCalledWith({
      type: 'conversationpost',
      data: { Artifact: '/hierarchicalrequirement/123', Text: '<p>hello</p>' },
      fetch: ['ObjectID'],
    });
  });

  it('fails when Rally answers without an ObjectID', async () => {
    const { api, create } = fakeApi({});
    create.mockReturnValueOnce(Effect.succeed({ CreateResult: { Object: {} as never, Errors: [], Warnings: [] } }));
    const exit = await Effect.runPromise(Effect.exit(client(api).addPost('/defect/1', 'x')));
    expect(exit._tag).toBe('Failure');
  });
});

describe('RallyTracker.discussions (PAN-6509 WI-2)', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('returns a discussion client bound to the tracker workspace', () => {
    const tracker = new RallyTracker({ apiKey: 'key', workspace: WORKSPACE });
    expect(tracker.discussions()).toBeInstanceOf(RallyDiscussions);
  });
});
