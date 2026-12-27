/**
 * PAN-7439: the reads of `gh … --json` that the server answers itself. `gh-json-pairs.json` holds what gh 2.108.0
 * printed for these made-up answers of GitHub (it was run against a local socket, `http_unix_socket`). No network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GH_ENVIRONMENT } from '../gh-api-fetch.js';
import { classifyGitHubRefusal } from '../classify.js';
import { parseGhJsonRead, readGhJson } from '../gh-json-read.js';
import { isNoAnswer } from '../no-answer.js';
import recorded from './gh-json-pairs.json' with { type: 'json' };

type Given = Record<string, unknown>;
interface Pair { args: string[]; given: Given; printed?: unknown; stderr?: string }
const pairs = recorded as unknown as Record<string, Pair>;

const fetchImpl = vi.fn<typeof fetch>();
const read = (args: string[], maxBuffer = 1_000_000) => readGhJson(args, { timeout: 5_000, maxBuffer, caller: 'merge' }, { fetchImpl, userToken: async () => 'token' });
const json = async (args: string[]) => JSON.parse((await read(args))!) as Record<string, never[]>;
const queryOf = (call: number) => JSON.parse(String(fetchImpl.mock.calls[call]![1]!.body)) as { query: string; variables: Record<string, unknown> };
const VIEW = ['pr', 'view', '7', '--repo', 'acme/web', '--json'];

function answerWith(given: Given): void {
  fetchImpl.mockImplementation(async (url) => {
    if ('status' in given && 'body' in given) return Response.json(given.body, { status: given.status as number });
    if ('runs' in given) return Response.json(String(url).includes('/workflows') ? given.workflows : given.runs);
    return Response.json(given);
  });
}

beforeEach(() => {
  for (const name of GH_ENVIRONMENT) vi.stubEnv(name, '');
  fetchImpl.mockReset();
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('gives what gh prints', () => {
  it.each(Object.entries(pairs).filter(([, pair]) => pair.printed !== undefined))('%s', async (_name, { args, given, printed }) => {
    answerWith(given);
    expect(await json(args)).toEqual(printed);
  });
});

describe('fails as gh does', () => {
  const failures = Object.entries(pairs).filter(([, pair]) => pair.stderr !== undefined);
  it.each(failures.filter(([name]) => !/^(?:issue list|run list)/.test(name)))('%s', async (_name, { args, given, stderr }) => {
    answerWith(given);
    const error = await read(args).catch((e: unknown) => e) as { code: number; stderr: string; message: string };
    expect(error).toMatchObject({ code: 1, stderr });
    expect(error.message).toContain(stderr);
    expect(classifyGitHubRefusal({ stderr: error.stderr }) !== null).toBe(/limit/.test(stderr!));
  });

  it('with the reason of a REST answer and for a repository without issues', async () => {
    answerWith(pairs['run list, not found']!.given);
    await expect(read(['run', 'list', '--repo', 'acme/web', '--json', 'name'])).rejects.toMatchObject({ stderr: expect.stringContaining('HTTP 404: Not Found (https://api.github.com/repos/acme/web/actions/runs') });
    const off = pairs['issue list, issues are off']!;
    answerWith(off.given);
    await expect(read(off.args)).rejects.toThrow(off.stderr!.trim());
  });

  it('as no answer when the connection fails, and as too long past maxBuffer', async () => {
    fetchImpl.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }));
    expect(isNoAnswer(await read([...VIEW, 'state']).catch((e: unknown) => e))).toBe(true);
    answerWith(pairs['pr view']!.given);
    await expect(read(pairs['pr view']!.args, 100)).rejects.toMatchObject({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
  });
});

describe('leaves the question to gh', () => {
  it.each<[string, string[]]>([
    ['an unknown field', [...VIEW, 'number,projectItems']],
    ['a name that every object has', [...VIEW, 'constructor']],
    ['no --json', ['pr', 'view', '7', '--repo', 'acme/web']],
    ['no --repo', ['pr', 'view', '7', '--json', 'number']],
    ['a branch', ['pr', 'view', 'feature/pan-7', '--repo', 'acme/web', '--json', 'number']],
    ['another host', ['pr', 'view', '7', '--repo', 'ghe.example/acme/web', '--json', 'number']],
    ['--jq', [...VIEW, 'number', '--jq', '.number']],
    ['an unknown option', ['pr', 'list', '--repo', 'acme/web', '--author', 'octo', '--json', 'number']],
    ['an unknown state', ['issue', 'list', '--repo', 'acme/web', '--state', 'merged', '--json', 'number']],
    ['a search in one branch', ['pr', 'list', '--repo', 'acme/web', '--search', 'x', '--head', 'y', '--json', 'number']],
    ['a write', ['pr', 'merge', '7', '--repo', 'acme/web']],
    ['a diff', ['pr', 'diff', '7', '--repo', 'acme/web']],
    ['the log of a run', ['run', 'view', '7', '--repo', 'acme/web', '--log-failed']],
  ])('for %s', async (_name, args) => {
    expect(await read(args)).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('for a certificate that only gh trusts, and for a workflow that is gone', async () => {
    fetchImpl.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: { code: 'SELF_SIGNED_CERT_IN_CHAIN' } }));
    expect(await read([...VIEW, 'state'])).toBeNull();
    const { args, given } = pairs['run list']!;
    answerWith({ ...given, workflows: { workflows: [] } });
    expect(await read(args)).toBeNull();
  });

  it('takes the host in front of the repository, as the pull request sync writes it', () => {
    expect(parseGhJsonRead(['pr', 'view', '7', '--repo', 'github.com/acme/web', '--json', 'state'])).toMatchObject({ owner: 'acme', repo: 'web', number: 7 });
  });
});

describe('reads every page', () => {
  /** 250 rows, 100 at a time; the cursor is where the next page starts. */
  function paged(row: (index: number) => unknown, after: string | null) {
    const from = Number(after ?? 0);
    const nodes = Array.from({ length: Math.min(100, 250 - from) }, (_, i) => row(from + i));
    return { nodes, pageInfo: { hasNextPage: from + 100 < 250, endCursor: String(from + 100) } };
  }
  const afterOf = (query: string) => /after:"(\d+)"/.exec(query)?.[1] ?? null;
  const text = (i: number) => ({ id: `C${i}`, author: null, body: '', reactionGroups: [] });
  const check = (i: number) => ({ __typename: 'StatusContext', context: `c${i}`, state: i === 249 ? 'FAILURE' : 'SUCCESS' });

  it.each<[string, (index: number) => unknown]>([
    ['comments', text],
    ['reviews', text],
    ['files', (i) => ({ path: `f${i}` })],
    ['statusCheckRollup', check],
  ])('of the %s of a pull request', async (field, row) => {
    fetchImpl.mockImplementation(async (_url, init) => {
      const page = paged(row, afterOf((JSON.parse(String(init!.body)) as { query: string }).query));
      return Response.json({ data: { repository: { pullRequest: { number: 7, [field]: field === 'statusCheckRollup' ? { nodes: [{ commit: { statusCheckRollup: { contexts: page } } }] } : page } } } });
    });
    const rows = (await json([...VIEW, field]))[field]!;
    expect(rows).toHaveLength(250);
    expect(new Set(rows.map((r) => JSON.stringify(r))).size).toBe(250);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('fails when a further page does not come, and never gives a short list', async () => {
    fetchImpl
      .mockResolvedValueOnce(Response.json({ data: { repository: { pullRequest: { number: 7, comments: paged(text, null) } } } }))
      .mockResolvedValueOnce(Response.json({ data: { repository: { pullRequest: null } } }));
    await expect(read([...VIEW, 'comments'])).rejects.toThrow('did not answer for acme/web#7');
  });

  it('of a list up to --limit, and not further', async () => {
    fetchImpl.mockImplementation(async (_url, init) => {
      const { variables } = JSON.parse(String(init!.body)) as { variables: { first: number; after: string | null } };
      const page = paged((number) => ({ number }), variables.after);
      return Response.json({ data: { repository: { pullRequests: { ...page, nodes: page.nodes.slice(0, variables.first) } } } });
    });
    const list = (limit: string) => read(['pr', 'list', '--repo', 'acme/web', '--state', 'all', '--limit', limit, '--json', 'number']).then((out) => JSON.parse(out!) as unknown[]);
    expect(await list('1000')).toHaveLength(250);
    fetchImpl.mockClear();
    expect(await list('120')).toHaveLength(120);
    expect([0, 1].map((call) => queryOf(call).variables)).toEqual([expect.objectContaining({ first: 100, after: null }), expect.objectContaining({ first: 20, after: '100' })]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('asks what gh asks', () => {
  it.each([
    ['pr list --search', '( abc123 ) is:merged repo:acme/web type:pr'],
    ['issue list --search', '( "Flaky" in:title ) repo:acme/web type:issue'],
    ['issue list --label', 'label:bug repo:acme/web state:open type:issue'],
  ])('%s', async (name, text) => {
    answerWith(pairs[name]!.given);
    await read(pairs[name]!.args);
    expect(queryOf(0).variables).toMatchObject({ text });
  });

  it('every state of a branch, and a closed list with the merged ones', async () => {
    answerWith(pairs['pr list']!.given);
    await read(pairs['pr list']!.args);
    expect(queryOf(0)).toMatchObject({ query: expect.stringContaining('states:[OPEN,CLOSED,MERGED]'), variables: { head: 'feature/pan-7', base: 'main' } });
    await read(['pr', 'list', '--repo', 'acme/web', '--state', 'closed', '--json', 'number']);
    expect(queryOf(1).query).toContain('states:[CLOSED,MERGED]');
  });
});
