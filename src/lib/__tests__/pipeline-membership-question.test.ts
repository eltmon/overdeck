/** PAN-7442: one GraphQL question about the issues of many repositories. */
import { beforeEach, describe, expect, it } from 'vitest';

import { NetworkPausedError } from '../network/network-call.js';
import { askMembership, PIPELINE_LABELS, resetCutOffReadsForTests, type RepositoryAnswer, type RepositoryQuestion } from '../pipeline-membership-question.js';

interface Issue { number: number; state: 'OPEN' | 'CLOSED'; labels: string[]; updatedAt: number }
interface Merge { head: string; at: number; fork?: boolean }
interface Repository { issues: Issue[]; merges: Merge[] }

const T0 = Date.parse('2026-12-26T12:00:00Z');
const iso = (at: number) => new Date(at).toISOString();
/** `count` issues from `from` on, each changed a second after the one before. */
const issues = (from: number, count: number, over: Partial<Issue> = {}): Issue[] =>
  Array.from({ length: count }, (_, i) => ({ number: from + i, state: 'OPEN', labels: [], updatedAt: T0 + i * 1_000, ...over }));

/** GitHub: it answers what the text of the query asks for, so a wrong cursor or filter gives wrong rows. */
let github: Record<string, Repository>;
let queries: string[];
let fail: (query: string, repository: string) => string | null;

function page(all: Issue[], args: string): unknown {
  // As on GitHub, a cursor names a row and not a position: a row that goes away before it moves nothing.
  const after = /after:"c(\d+)"/.exec(args)?.[1];
  const from = after === undefined ? 0 : all.findIndex(({ number }) => number === Number(after)) + 1;
  const to = from + Number(/first:(\d+)/.exec(args)![1]);
  return {
    totalCount: all.length,
    pageInfo: { hasNextPage: to < all.length, endCursor: `c${all[Math.min(to, all.length) - 1]?.number ?? 0}` },
    nodes: all.slice(from, to).map(({ number, state, labels }) => ({ number, state, labels: { nodes: labels.map((name) => ({ name })) } })),
  };
}

function answerOf({ issues: all, merges }: Repository, body: string): Record<string, unknown> {
  const answer: Record<string, unknown> = {};
  const byChange = [...all].sort((a, b) => a.updatedAt - b.updatedAt);
  for (const [, alias, args] of body.matchAll(/(\w+):(?:issues|pullRequests)\((.*?)\)\{/g)) {
    if (alias === 'newest') answer.newest = { nodes: byChange.slice(-1).map(({ updatedAt }) => ({ updatedAt: iso(updatedAt) })) };
    if (alias === 'count') answer.count = { totalCount: all.filter(({ state }) => state === 'OPEN').length };
    if (alias === 'labelled') {
      const wanted = JSON.parse(/labels:(\[.*?\])/.exec(args!)![1]!) as string[];
      answer.labelled = page(all.filter(({ labels }) => labels.some((label) => wanted.includes(label))), args!);
    }
    if (alias === 'issues') {
      const since = /since:"([^"]+)"/.exec(args!)?.[1];
      answer.issues = page(since ? byChange.filter(({ updatedAt }) => updatedAt >= Date.parse(since)) : all.filter(({ state }) => state === 'OPEN'), args!);
    }
    if (alias === 'merged') {
      const newest = [...merges].sort((a, b) => b.at - a.at);
      answer.merged = {
        pageInfo: { hasNextPage: newest.length > 100 },
        nodes: newest.slice(0, 100).map(({ head, at, fork }) => ({ headRefName: head, updatedAt: iso(at), isCrossRepository: fork === true })),
      };
    }
  }
  return answer;
}

const graphql = async (query: string) => {
  queries.push(query);
  const data: Record<string, unknown> = {};
  const errors: unknown[] = [];
  for (const [, alias, owner, name, body] of query.matchAll(/^(r\d+):repository\(owner:"([^"]+)",name:"([^"]+)"\)\{(.*)\}$/gm)) {
    const repository = `${owner}/${name}`;
    const message = fail(query, repository) ?? (github[repository] ? null : `Could not resolve to a Repository with the name '${repository}'.`);
    data[alias!] = message === null ? answerOf(github[repository]!, body!) : null;
    if (message !== null) errors.push({ type: 'NOT_FOUND', path: [alias], message });
  }
  return { data, errors };
};

const ask = (...questions: RepositoryQuestion[]) => askMembership(questions, graphql);
const changes = (repository: string, labelled = false): RepositoryQuestion => ({ repository, since: T0, labelled });
const answered = (answer: RepositoryAnswer | Error | undefined): RepositoryAnswer => {
  if (!answer || answer instanceof Error) throw answer ?? new Error('no answer');
  return answer;
};
const numbers = (list: ReadonlyArray<{ number: number }> | undefined) => list?.map(({ number }) => number).sort((a, b) => a - b);

beforeEach(() => {
  queries = [];
  fail = () => null;
  github = {
    'O/one': {
      issues: [
        ...issues(1, 1, { labels: ['bug', 'in-review'], updatedAt: T0 }),
        ...issues(2, 1, { state: 'CLOSED', updatedAt: T0 + 5_000 }),
        ...issues(3, 1, { updatedAt: T0 - 5_000 }),
        ...issues(4, 1, { state: 'CLOSED', labels: ['planning'], updatedAt: T0 - 9_000 }),
      ],
      merges: [{ head: 'feature/o-2', at: T0 }],
    },
    'O/two': { issues: issues(1, 2), merges: [] },
  };
});

describe('askMembership', () => {
  it('asks for all repositories in one request', async () => {
    const names = Array.from({ length: 11 }, (_, i) => `O/r${i}`);
    for (const name of names) github[name] = structuredClone(github['O/one']!);
    const before = Date.now();
    const answers = await ask(...names.map((name, i) => changes(name, i < 9)));
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('rateLimit{cost remaining resetAt limit}');
    expect([...answers.keys()]).toEqual(names.map((name) => name.toLowerCase()));
    for (const name of names.slice(0, 9)) {
      const answer = answered(answers.get(name.toLowerCase()));
      expect(answer).toEqual({
        readAt: answer.readAt, since: T0, openCount: 2, newestChange: iso(T0 + 5_000),
        issues: [{ number: 1, state: 'open', labels: ['bug', 'in-review'] }, { number: 2, state: 'closed', labels: [] }],
        labelled: [{ number: 1, state: 'open', labels: ['bug', 'in-review'] }, { number: 4, state: 'closed', labels: ['planning'] }],
        merged: { heads: ['feature/o-2'], since: null },
      });
      expect(answer.readAt).toBeGreaterThanOrEqual(before);
    }
    expect(answered(answers.get('o/r10'))).not.toHaveProperty('labelled');
  });

  it('puts at most 20 issue lists in a request', async () => {
    const names = Array.from({ length: 11 }, (_, i) => `O/r${i}`);
    for (const name of names) github[name] = github['O/two']!;
    expect((await ask(...names.map((name) => changes(name, true)))).size).toBe(11);
    expect(queries.map((query) => query.match(/^r\d+:/gm)!.length)).toEqual([10, 1]);
  });

  it('follows the pages of more than 100 changed issues', async () => {
    github['O/one'] = { issues: [...issues(1, 250), ...issues(1_000, 60, { updatedAt: T0 - 1_000 })], merges: [] };
    const answers = await ask(changes('O/one'), changes('O/two'));
    expect(numbers(answered(answers.get('o/one')).issues)).toEqual(numbers(issues(1, 250)));
    expect(answered(answers.get('o/one')).since).toBe(T0);
    // Two more pages, for that repository alone.
    expect(queries.map((query) => query.match(/^r\d+:/gm)!.length)).toEqual([2, 1, 1]);
  });

  it('reads all open issues when more changed than are open', async () => {
    const open = issues(500, 130, { updatedAt: T0 - 60_000 });
    const labelled = issues(1, 120, { state: 'CLOSED', labels: ['epic'] });
    github['O/one'] = { issues: [...labelled, ...issues(200, 80, { state: 'CLOSED' }), ...open], merges: [] };
    const answer = answered((await ask(changes('O/one'))).get('o/one'));
    expect(answer.since).toBeNull();
    expect(numbers(answer.issues)).toEqual(numbers(open));
    expect(numbers(answer.labelled)).toEqual(numbers(labelled));
    // The changes, all open ones with the labelled ones, and the second page of both.
    expect(queries).toHaveLength(3);
  });

  it('reads all open issues when that is asked for', async () => {
    github['O/one'] = { issues: [...issues(1, 101), ...issues(300, 5, { state: 'CLOSED' })], merges: [] };
    const answer = answered((await ask({ repository: 'O/one', since: null, labelled: true })).get('o/one'));
    expect(numbers(answer.issues)).toEqual(numbers(issues(1, 101)));
    expect(answer.openCount).toBe(101);
    expect(queries).toHaveLength(2);
  });

  it.each([
    ['is refused', () => { throw new Error('HTTP 502'); }],
    ['has an error', () => 'Something went wrong'],
  ])('a page that %s makes the repository unknown, never short', async (_what, failure) => {
    github['O/one'] = { issues: issues(1, 250), merges: [] };
    fail = (query) => (query.includes('after:"c200"') ? failure() : null);
    const answers = await ask(changes('O/one'), changes('O/two'));
    expect(answers.get('o/one')).toBeInstanceOf(Error);
    expect(numbers(answered(answers.get('o/two')).issues)).toEqual([1, 2]);
  });

  it('an unreadable repository fails alone', async () => {
    const answers = await ask(changes('O/one'), changes('O/gone'), changes('O/two'));
    expect(String(answers.get('o/gone'))).toContain("Could not resolve to a Repository with the name 'O/gone'");
    expect(numbers(answered(answers.get('o/one')).issues)).toEqual([1, 2]);
    expect(numbers(answered(answers.get('o/two')).issues)).toEqual([1, 2]);
  });

  it('a part that GitHub could not give makes the repository unknown', async () => {
    const answers = await askMembership([changes('O/one', true), changes('O/two')], async (query) => {
      const { data } = await graphql(query);
      (data.r0 as Record<string, unknown>).labelled = null;
      return { data, errors: [{ path: ['r0', 'labelled'], message: 'timed out' }] };
    });
    expect(String(answers.get('o/one'))).toContain('timed out');
    expect(answers.get('o/two')).not.toBeInstanceOf(Error);
  });

  it('throws when the request fails as a whole', async () => {
    const refused = new Error('refused');
    await expect(askMembership([changes('O/one')], async () => { throw refused; })).rejects.toBe(refused);
    await expect(askMembership([changes('O/one')], async () => ({ data: null, errors: [{ message: 'no' }] }))).rejects.toThrow('no');
  });

  it('leaves out merges from forks', async () => {
    github['O/one']!.merges = [{ head: 'feature/o-1', at: T0 + 1, fork: true }, { head: 'feature/o-2', at: T0 }];
    expect(answered((await ask(changes('O/one'))).get('o/one')).merged).toEqual({ heads: ['feature/o-2'], since: null });
  });

  it('says how far back the merges reach when there are more', async () => {
    github['O/one']!.merges = Array.from({ length: 150 }, (_, i) => ({ head: `feature/o-${i}`, at: T0 + i * 1_000, fork: i === 50 }));
    const { merged } = answered((await ask(changes('O/one'))).get('o/one'));
    expect(merged.heads).toHaveLength(99);
    expect(merged.since).toBe(T0 + 50_000);
  });

  it('asks for every label that a gather reads', () => {
    expect([...PIPELINE_LABELS].sort()).toEqual(['epic', 'in-planning', 'in-progress', 'in-review', 'planning', 'ready', 'verifying-on-main']);
  });

  describe('cut off by the limit for looks (PAN-7499)', () => {
    /** One place for each try: the first request goes, the next is refused. */
    let places: number;
    const limited = async (query: string) => {
      if (places === 0) throw new NetworkPausedError('api.github.com', 'budget', Date.now() + 5_000);
      places -= 1;
      return graphql(query);
    };
    const all: RepositoryQuestion = { repository: 'o/r', since: null, labelled: true };
    const tryWith = async (count: number, question = all) => {
      places = count;
      return askMembership([question], limited).then((answers) => answers.get('o/r')!, (error: unknown) => error as Error);
    };
    const numbers = (answer: RepositoryAnswer | Error) => (answer as RepositoryAnswer).issues.map(({ number }) => number).sort((a, b) => a - b);

    beforeEach(() => { resetCutOffReadsForTests(); });

    it('goes on at the page where it stopped, so it ends with one place for each try', async () => {
      github['o/r'] = { issues: issues(1, 450), merges: [] };
      const tries: Array<RepositoryAnswer | Error> = [];
      while (tries.length < 10 && (tries.length === 0 || tries.at(-1) instanceof Error)) tries.push(await tryWith(1));
      // 5 pages, and the question for what changed meanwhile.
      expect(tries).toHaveLength(6);
      expect(queries).toHaveLength(6);
      expect(numbers(tries.at(-1)!)).toEqual(Array.from({ length: 450 }, (_, i) => i + 1));
    });

    it('has what was opened, closed and labelled meanwhile, and says the newest change', async () => {
      github['o/r'] = { issues: issues(1, 250, { labels: [PIPELINE_LABELS[0]!] }), merges: [] };
      expect(await tryWith(1)).toBeInstanceOf(Error);
      const now = Date.now(); // wall-clock-ok: only compared with itself
      Object.assign(github['o/r'].issues[0]!, { state: 'CLOSED', updatedAt: now });
      Object.assign(github['o/r'].issues[1]!, { labels: [], updatedAt: now });
      github['o/r'].issues.push({ number: 999, state: 'OPEN', labels: [PIPELINE_LABELS[1]!], updatedAt: now + 1_000 });
      const answer = await tryWith(9) as RepositoryAnswer;
      expect(numbers(answer)).toEqual([...Array.from({ length: 249 }, (_, i) => i + 2), 999]);
      expect(answer).toMatchObject({ hasLateChanges: true, since: null, openCount: 250, newestChange: iso(now + 1_000) });
      const labelled = answer.labelled!.map(({ number }) => number);
      // The closed one still has its label.
      expect([1, 2, 3, 999].map((number) => labelled.includes(number))).toEqual([true, false, true, true]);
    });

    it('also when more changed than are open, where the first request only says so', async () => {
      github['o/r'] = { issues: [...issues(1, 150, { state: 'CLOSED' }), ...issues(500, 120)], merges: [] };
      const question = changes('o/r');
      expect(await tryWith(1, question)).toBeInstanceOf(Error);
      expect(await tryWith(1, question)).toBeInstanceOf(Error);
      const answer = await tryWith(2, question) as RepositoryAnswer;
      expect(answer.since).toBeNull();
      expect(numbers(answer)).toEqual(Array.from({ length: 120 }, (_, i) => 500 + i));
    });

    it('is still there when the request for another repository is refused, and that one comes first', async () => {
      github['o/r'] = { issues: issues(1, 450), merges: [] };
      github['o/other'] = { issues: issues(1, 3), merges: [] };
      const other: RepositoryQuestion = { ...all, repository: 'o/other' };
      expect(await tryWith(3)).toBeInstanceOf(Error);
      places = 0;
      await expect(askMembership([all, other], limited)).rejects.toThrow();
      queries = [];
      places = 99;
      const answers = await askMembership([all, other], limited);
      expect([numbers(answers.get('o/r')!).length, numbers(answers.get('o/other')!).length]).toEqual([450, 3]);
      expect(queries.map((query) => /after:"c(\d+)"/.exec(query)?.[1] ?? 'first')).toEqual(['first', '300', '400', 'first']);
    });

    it('two questions at once do not turn the same pages: each has the whole list', async () => {
      github['o/r'] = { issues: issues(1, 450), merges: [] };
      expect(await tryWith(2)).toBeInstanceOf(Error);
      places = 99;
      const both = await Promise.all([askMembership([all], limited), askMembership([all], limited)]);
      expect(both.map((answers) => numbers(answers.get('o/r')!).length)).toEqual([450, 450]);
    });

    it('starts over after another error and for another question, and asks nothing twice without a refusal', async () => {
      github['o/r'] = { issues: issues(1, 250), merges: [] };
      expect(await tryWith(2)).toBeInstanceOf(Error);
      fail = () => 'gone';
      expect(await tryWith(1)).toBeInstanceOf(Error);
      fail = () => null;
      queries = [];
      expect(numbers(await tryWith(9))).toHaveLength(250);
      expect(queries).toHaveLength(3);
      expect(await tryWith(9)).not.toHaveProperty('hasLateChanges');
      expect(await tryWith(1)).toBeInstanceOf(Error);
      queries = [];
      expect(numbers(await tryWith(9, changes('o/r')))).toHaveLength(250);
      expect(queries.some((query) => query.includes('after:"c100"') && query.includes('states:OPEN'))).toBe(false);
    });
  });
});
