/**
 * PAN-7496: after each kind of change, the question for what changed gives the same candidates as a search of all issues.
 * GitHub is made up: it answers both questions from the same issues and pull requests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CLOSED_BY_REFERENCE_SCAN_MS, listClosedByReferenceIssues, resetClosedByReferenceForTests } from '../closed-by-reference.js';

const SLUG = 'acme/r1';
const DAY = 24 * 60 * 60_000;
interface World {
  issues: Map<number, { state: 'OPEN' | 'CLOSED'; labels: string[]; closedBy: number[]; updatedAt: number }>;
  prs: Map<number, { branch: string; state: string; updatedAt: number }>;
}
let world: World;
let now: number;
let mark: number;
let asked: string[];
let kept: Map<string, unknown>;
let answers: ((query: string) => string) | null;

const iso = (at: number) => new Date(at).toISOString();
const row = (number: number) => {
  const { state, labels, closedBy, updatedAt } = world.issues.get(number)!;
  return {
    number, state, updatedAt: iso(updatedAt), repository: { nameWithOwner: SLUG }, labels: { nodes: labels.map((name) => ({ name })) },
    closedByPullRequestsReferences: { nodes: closedBy.map((pr) => ({ number: pr, state: world.prs.get(pr)!.state, mergedAt: null, headRefName: world.prs.get(pr)!.branch, repository: { nameWithOwner: SLUG } })) },
  };
};
const newest = <T extends { updatedAt: number }>(all: Map<number, T>) => [...all].sort(([, a], [, b]) => b.updatedAt - a.updatedAt);

async function gh(args: string[]): Promise<string> {
  const query = args.find((arg) => arg.startsWith('query='))!;
  if (answers) return answers(query);
  if (query.includes('search(')) {
    asked.push('search');
    const linked = [...world.issues].filter(([, issue]) => issue.state === 'OPEN' && issue.closedBy.length > 0).map(([number]) => number);
    const from = Number(args.find((arg) => arg.startsWith('after='))?.slice(6) ?? 0);
    return JSON.stringify({ data: { search: { pageInfo: { hasNextPage: from + 100 < linked.length, endCursor: String(from + 100) }, nodes: linked.slice(from, from + 100).map(row) } } });
  }
  asked.push('changes');
  const since = Date.parse(/since: "([^"]+)"/.exec(query)![1]!);
  const issues = newest(world.issues).filter(([, issue]) => issue.updatedAt >= since).map(([number]) => number);
  const merged = newest(world.prs).filter(([, pr]) => pr.state === 'MERGED').slice(0, 50);
  return JSON.stringify({ data: { r0: {
    issues: { pageInfo: { hasNextPage: issues.length > 100 }, nodes: issues.slice(0, 100).map(row) },
    merged: { nodes: merged.map(([number, pr]) => ({ updatedAt: iso(pr.updatedAt), closingIssuesReferences: { nodes: [...world.issues].filter(([, issue]) => issue.closedBy.includes(number)).map(([issue]) => row(issue)) } })) },
  } } });
}
const deps = (store = kept) => ({
  repos: () => [{ owner: 'acme', repo: 'r1', prefix: 'STA' }], gh, hasWorkspace: () => false, changeMark: () => `m${mark}`,
  kept: { get: (key: string) => (store.has(key) ? { value: structuredClone(store.get(key)) as never, at: now } : null), set: (key: string, _: string, value: unknown) => { store.set(key, structuredClone(value)); } },
});
const look = async () => {
  now += CLOSED_BY_REFERENCE_SCAN_MS;
  asked = [];
  return (await listClosedByReferenceIssues(now, deps())).sort((a, b) => a.issueId.localeCompare(b.issueId));
};
/** What somebody finds who knows nothing yet. */
const searchedAll = async () => {
  const [before, last] = [asked, new Map(kept)];
  resetClosedByReferenceForTests();
  const all = (await listClosedByReferenceIssues(now, deps(new Map()))).sort((a, b) => a.issueId.localeCompare(b.issueId));
  resetClosedByReferenceForTests();
  [asked, kept] = [before, last];
  return all;
};
/** Something happens between two looks. */
const change = (edit: (at: number) => void) => { mark += 1; edit(now + 60_000); };

beforeEach(async () => {
  resetClosedByReferenceForTests();
  now = Date.parse('2026-12-26T12:00:00Z');
  mark = 1;
  kept = new Map();
  answers = null;
  const old = now - 30 * DAY;
  world = {
    prs: new Map([[1, { branch: 'feature/sta-900', state: 'MERGED', updatedAt: old }], [2, { branch: 'feature/sta-901', state: 'OPEN', updatedAt: old }], [3, { branch: 'main', state: 'MERGED', updatedAt: old }]]),
    issues: new Map(Array.from({ length: 450 }, (_, index) => [1_000 + index, { state: 'OPEN' as const, labels: [], closedBy: [index % 100 === 0 ? 1 : index % 2 ? 2 : 3], updatedAt: old + index }])),
  };
  expect(await look()).toHaveLength(5);
  expect(asked).toHaveLength(5);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('listClosedByReferenceIssues after a change (PAN-7496)', () => {
  it.each<[string, (at: number) => void, number]>([
    ['an issue was closed', (at) => Object.assign(world.issues.get(1_000)!, { state: 'CLOSED', updatedAt: at }), 4],
    ['an issue got a label of its own work', (at) => Object.assign(world.issues.get(1_100)!, { labels: ['planned'], updatedAt: at }), 4],
    ['an issue got a label that says nothing', (at) => Object.assign(world.issues.get(1_100)!, { labels: ['performance'], updatedAt: at }), 5],
    ['a merged pull request closes one more issue', (at) => Object.assign(world.issues.get(1_002)!, { closedBy: [1], updatedAt: at }), 6],
    ['a pull request merged, and GitHub did not mark its 225 issues as changed', (at) => Object.assign(world.prs.get(2)!, { state: 'MERGED', updatedAt: at }), 230],
    ['five issues changed and none became a candidate', (at) => { for (let n = 1_001; n < 1_006; n += 1) world.issues.get(n)!.updatedAt = at; }, 5],
  ])('%s: one request, and the same candidates', async (_, edit, candidates) => {
    change(edit);
    const found = await look();
    expect(asked).toEqual(['changes']);
    expect(found).toHaveLength(candidates);
    expect(found).toEqual(await searchedAll());
  });

  it('also after a restart', async () => {
    resetClosedByReferenceForTests();
    change((at) => Object.assign(world.issues.get(1_000)!, { state: 'CLOSED', updatedAt: at }));
    expect(await look()).toHaveLength(4);
    expect(asked).toEqual(['changes']);
  });

  it('searches everything when more than one page changed, and once a day', async () => {
    change((at) => { for (let n = 1_000; n < 1_150; n += 1) world.issues.get(n)!.updatedAt = at; });
    await look();
    expect(asked).toEqual(['changes', 'search', 'search', 'search', 'search', 'search']);
    now += DAY;
    change((at) => { world.issues.get(1_001)!.updatedAt = at; });
    await look();
    expect(asked).toEqual(Array(5).fill('search'));
  });

  it('asks for eleven repositories together, and searches one of them as a whole at a look', async () => {
    resetClosedByReferenceForTests();
    const slugs = Array.from({ length: 11 }, (_, n) => `acme/r${n + 1}`);
    const calls: string[] = [];
    const many = { ...deps(), repos: () => slugs.map((slug, n) => ({ owner: 'acme', repo: slug.slice(5), prefix: `ST${String.fromCharCode(65 + n)}` })), gh: async (args: string[]) => {
      const query = args.find((arg) => arg.startsWith('query='))!;
      if (query.includes('search(')) { calls.push(args.find((arg) => arg.startsWith('search='))!.slice(12).split(' ')[0]!); return JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false }, nodes: [] } } }); }
      const aliases = [...query.matchAll(/(r\d+): repository/g)].map(([, alias]) => alias!);
      calls.push(`changes of ${aliases.length}`);
      return JSON.stringify({ data: Object.fromEntries(aliases.map((alias) => [alias, { issues: { pageInfo: { hasNextPage: false }, nodes: [] }, merged: { nodes: [] } }])) });
    } };
    const pass = async (later: number) => { now += later; mark += 1; calls.length = 0; await listClosedByReferenceIssues(now, many); return [...calls]; };
    await pass(CLOSED_BY_REFERENCE_SCAN_MS);
    expect(await pass(CLOSED_BY_REFERENCE_SCAN_MS)).toEqual(['changes of 11']);
    const days = [await pass(DAY), await pass(CLOSED_BY_REFERENCE_SCAN_MS), await pass(CLOSED_BY_REFERENCE_SCAN_MS)];
    expect(days.map((day) => day[0])).toEqual(Array(3).fill('changes of 10'));
    expect(new Set(days.map((day) => day[1])).size).toBe(3);
  });

  it('searches everything when the short question fails, and keeps the last answer when GitHub does not answer at all', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    change((at) => Object.assign(world.issues.get(1_000)!, { state: 'CLOSED', updatedAt: at }));
    let calls = 0;
    answers = () => { calls += 1; throw Object.assign(new Error('gh failed'), { stderr: 'error connecting to api.github.com' }); };
    expect(await look()).toHaveLength(5);
    expect(calls).toBe(1);
    answers = (query) => { answers = null; if (query.includes('filterBy')) throw new Error('HTTP 502'); return ''; };
    expect(await look()).toHaveLength(4);
    expect(asked).toEqual(Array(5).fill('search'));
  });
});
