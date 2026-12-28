/** PAN-7442: one question for every repository that changed, and an answer only for the mark it was asked under. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../tests/helpers/eventually.js';
import { isDeliberate, isWaitedFor, NetworkPausedError, withDeliberateLane } from '../network/network-call.js';
import { createMembershipBatch, GitHubStateUnknownError, LAGGING_RETRY_MS, type MembershipNeed } from '../pipeline-membership-batch.js';

const T0 = Date.parse('2026-12-26T12:00:00Z');
const iso = (seconds: number) => new Date(T0 + seconds * 1_000).toISOString();
const need = (over: Partial<MembershipNeed> = {}): MembershipNeed => ({ since: T0 - 60_000, labelled: false, ...over });

/** What GitHub's copy says: the newest issue change, and the label of issue 1. */
let github: Map<string, { newest: string; label: string }>;
let marks: Map<string, string | undefined>;
let needs: Map<string, MembershipNeed | null>;
/** The repositories of every request. */
let requests: string[][];
let before: (repositories: string[]) => void | Promise<void>;
const wait = vi.fn(async (_ms: number) => undefined as void);
let batch: ReturnType<typeof createMembershipBatch>;

const graphql = async (query: string) => {
  const targets = [...query.matchAll(/^(r\d+):repository\(owner:"([^"]+)",name:"([^"]+)"\)/gm)].map(([, alias, owner, name]) => ({ alias: alias!, repository: `${owner}/${name}` }));
  requests.push(targets.map(({ repository }) => repository));
  await before(requests.at(-1)!);
  const rows = (label: string) => ({ totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ number: 1, state: 'OPEN', labels: { nodes: [{ name: label }] } }] });
  return {
    errors: [],
    data: Object.fromEntries(targets.map(({ alias, repository }) => {
      const { newest, label } = github.get(repository)!;
      return [alias, { newest: { nodes: [{ updatedAt: newest }] }, count: { totalCount: 1 }, issues: rows(label), labelled: rows(label), merged: { pageInfo: { hasNextPage: false }, nodes: [] } }];
    })),
  };
};
const change = (repository: string, seconds: number, label = `at-${seconds}`) => {
  github.set(repository, { newest: iso(seconds), label });
  marks.set(repository, iso(seconds));
};
const labelOf = async (repository: string, wanted = need()) => (await batch.ask(repository, wanted)).issues[0]!.labels[0];

beforeEach(() => {
  github = new Map();
  marks = new Map();
  requests = [];
  before = () => undefined;
  wait.mockReset().mockResolvedValue(undefined);
  for (const name of ['O/a', 'O/b', 'O/c']) change(name, 0);
  needs = new Map([['O/a', need()], ['O/b', need()], ['O/c', need()]]);
  batch = createMembershipBatch({ graphql, wait, repositories: () => ['O/a', 'O/b', 'O/c'], needOf: (name) => needs.get(name) ?? null, markOf: (name) => marks.get(`O/${name.split('/')[1]!.toLowerCase()}`) });
});

describe('createMembershipBatch', () => {
  it('asks for every changed repository when the first one asks', async () => {
    needs.set('O/c', null);
    await batch.ask('O/a', need());
    needs.set('O/a', null);
    const second = await batch.ask('o/B', need());
    expect(second).toMatchObject({ mark: iso(0), openCount: 1 });
    expect(requests).toEqual([['O/a', 'O/b']]);
  });

  describe('with many repositories (PAN-7681)', () => {
    const many = (count: number, prefix = 'O/n') => Array.from({ length: count }, (_, i) => `${prefix}${i}`);
    const start = (repositories: string[], asksAlong?: (repository: string) => boolean, wanted = need()) => {
      const spelled = new Map(repositories.map((name) => [name.toLowerCase(), name]));
      for (const name of repositories) {
        change(name, 0);
        needs.set(name, wanted);
      }
      batch = createMembershipBatch({ graphql, wait, repositories: () => repositories, ...(asksAlong ? { asksAlong } : {}), needOf: (name) => needs.get(name) ?? null, markOf: (name) => marks.get(spelled.get(name.toLowerCase())!) });
    };

    it('500 quiet ones only fill the free places of the one request', async () => {
      start(many(500), () => false);
      await batch.ask('O/n7', need());
      expect(requests.map((names) => names.length)).toEqual([20]);
      expect(requests[0]![0]).toBe('O/n7');
    });

    it('counts the list of labelled issues as a second one', async () => {
      start(many(500), () => false, need({ labelled: true }));
      await batch.ask('O/n7', need());
      expect(requests.map((names) => names.length)).toEqual([10]);
    });

    it('25 that always go along are all asked, before any quiet one', async () => {
      start([...many(100, 'O/quiet'), ...many(25)], (name) => name.startsWith('O/n'));
      await batch.ask('O/n0', need());
      expect(requests.map((names) => names.length)).toEqual([20, 5]);
      expect(new Set(requests.flat())).toEqual(new Set(many(25)));
    });

    it('takes all along without a rule', async () => {
      start(many(45));
      await batch.ask('O/n0', need());
      expect(requests.map((names) => names.length)).toEqual([20, 20, 5]);
    });
  });

  it('is a look of Overdeck, also when somebody\'s command needs it first (PAN-7570)', async () => {
    const seen: string[] = [];
    before = () => { seen.push(`${isDeliberate()} ${isWaitedFor()}`); };
    await withDeliberateLane(() => batch.ask('O/a', need()));
    change('O/a', 5);
    await batch.ask('O/a', need());
    expect(seen).toEqual(['false true', 'false false']);
  });

  it('gives an answer that was asked along to one gather only', async () => {
    await batch.ask('O/a', need());
    await batch.ask('O/b', need());
    needs.set('O/a', null);
    await batch.ask('O/b', need());
    // The other one is still there, so it is not asked about again.
    expect(requests).toEqual([['O/a', 'O/b', 'O/c'], ['O/b']]);
  });

  it('does not use an answer from before a second change', async () => {
    await batch.ask('O/a', need());
    change('O/b', 4, 'in-review');
    expect(await labelOf('O/b')).toBe('in-review');
    expect(requests).toHaveLength(2);
  });

  it('does not join a request that left before a second change, but joins one that left after it', async () => {
    let answer!: () => void;
    before = () => new Promise<void>((resolve) => { answer = resolve; });
    const old = batch.ask('O/a', need());
    await eventually(() => expect(requests).toHaveLength(1));
    const joined = batch.ask('O/b', need());
    before = () => undefined;
    change('O/a', 4, 'in-review');
    expect(await labelOf('O/a')).toBe('in-review');
    expect(requests).toEqual([['O/a', 'O/b', 'O/c'], ['O/a']]);
    answer();
    await Promise.all([old, joined]);
    expect(requests).toHaveLength(2);
  });

  it('asks again when an answer does not say enough', async () => {
    await batch.ask('O/a', need());
    needs.clear();
    await batch.ask('O/b', need({ labelled: true }));
    await batch.ask('O/c', need({ since: T0 - 120_000 }));
    expect(requests).toEqual([['O/a', 'O/b', 'O/c'], ['O/b'], ['O/c']]);
  });

  it('answers a fresh question from no answer that is there', async () => {
    await batch.ask('O/a', need());
    needs.clear();
    await batch.ask('O/b', need(), { fresh: true });
    expect(requests).toHaveLength(2);
  });

  it('asks again after 2 s when GitHub answers from before the mark, then says unknown', async () => {
    marks.set('O/a', iso(10));
    marks.set('O/b', iso(10));
    wait.mockImplementationOnce(async () => { change('O/b', 10); });
    await expect(batch.ask('O/a', need())).rejects.toBeInstanceOf(GitHubStateUnknownError);
    expect(wait.mock.calls).toEqual([[LAGGING_RETRY_MS]]);
    expect(requests).toEqual([['O/a', 'O/b', 'O/c'], ['O/a', 'O/b']]);
    // The copy caught up for the other one meanwhile.
    expect(await labelOf('O/b')).toBe('at-10');
    expect(requests).toHaveLength(2);
  });

  it.each([['is not a time', 'none since 7'], ['lies before the wanted time', iso(-3_600)]])('does not compare a mark that %s', async (_what, mark) => {
    github.set('O/a', { newest: iso(-7_200), label: 'bug' });
    marks.set('O/a', mark);
    expect(await labelOf('O/a')).toBe('bug');
    expect(wait).not.toHaveBeenCalled();
  });

  it('asks for the one alone when the request for several fails', async () => {
    before = (repositories) => { if (repositories.length > 1) throw new Error('HTTP 502'); };
    expect(await labelOf('O/a')).toBe('at-0');
    expect(requests).toEqual([['O/a', 'O/b', 'O/c'], ['O/a']]);
  });

  it('does not ask again after a refusal', async () => {
    const refusal = new NetworkPausedError('api.github.com', 'offline', Date.now());
    before = () => { throw refusal; };
    await expect(batch.ask('O/a', need())).rejects.toBe(refusal);
    expect(requests).toHaveLength(1);
  });

  it('answers the one that asks also when the others cannot be listed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    batch = createMembershipBatch({ graphql, wait, repositories: () => { throw new Error('projects.yaml'); }, needOf: () => null, markOf: (name) => marks.get(name) });
    expect(await labelOf('O/a')).toBe('at-0');
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('holds nothing without a mark: only calls of the same turn share a question', async () => {
    marks.clear();
    const two = [batch.ask('O/a', need()), batch.ask('O/a', need({ labelled: true }))];
    await Promise.all(two);
    await batch.ask('O/a', need());
    expect(requests).toEqual([['O/a'], ['O/a']]);
  });
});
