/** PAN-7439: agents' reads on the local door, over the real socket. A local HTTP server stands in for GitHub. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../tests/helpers/eventually.js';
import { startGitHubConnection } from '../../../lib/github-quota/connection.js';
import { flushLedgerWrites, readLedgerWindow } from '../../../lib/github-quota/ledger.js';
import { ASK_DIRECTLY, askedAgeFile, gitHubSocketPath } from '../../../lib/github-quota/local-door-protocol.js';
import { setGitHubLocalState, type GitHubLocalState } from '../../../lib/github-state/local-state.js';
import { forgetAgentReadsForTests } from '../github-socket-agents.js';
import { startGitHubSocket } from '../github-socket.js';

const { user } = vi.hoisted(() => ({ user: { token: 'gho_made-up' as string | null, forgotten: 0 } }));
vi.mock('../../../lib/github-quota/user-token.js', () => ({ getGhUserToken: async () => user.token, noteGhTokenRefused: () => { user.forgotten += 1; } }));

interface Answer { status: number; headers: IncomingHttpHeaders; body: string }
interface Asked { method?: string; body?: unknown; agent?: string; mode?: 'kept' | 'fresh'; headers?: Record<string, string> }

let home: string;
let gitHub: Server;
let handle: (request: IncomingMessage, response: ServerResponse) => void;
let received: Array<{ what: string; headers: IncomingHttpHeaders; body: string }>;
let stops: Array<() => unknown>;
let changed: (repositories: readonly string[]) => void;
let now: number;

/** What the `gh` of an agent sends. */
function ask(path: string, { method = 'GET', body, agent = 'agent-pan-1', mode = 'kept', headers = {} }: Asked = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const sent = httpRequest({
      socketPath: gitHubSocketPath()!, path, method,
      headers: { host: 'api.github.com', authorization: `token overdeck.${agent}.${mode}`, accept: 'application/json', ...headers },
    }, (response) => {
      let text = '';
      response.on('data', (part: Buffer) => { text += String(part); });
      response.on('end', () => { resolve({ status: response.statusCode!, headers: response.headers, body: text }); });
    });
    sent.on('error', reject);
    sent.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const query = (text: string, variables: Record<string, unknown> = { owner: 'O', repo: 'R' }) => ({ method: 'POST', body: { query: text, variables } });
const refused = { status: 503, body: JSON.stringify({ message: ASK_DIRECTLY }) };

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'gh-agents-'));
  vi.stubEnv('OVERDECK_HOME', home);
  now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  [received, stops, user.token, user.forgotten] = [[], [], 'gho_made-up', 0];
  handle = (_request, response) => { response.end(JSON.stringify({ answer: received.length })); };
  gitHub = createServer((request, response) => {
    let body = '';
    request.on('data', (part: Buffer) => { body += String(part); });
    request.on('end', () => {
      received.push({ what: `${request.method} ${request.url}`, headers: request.headers, body });
      handle(request, response);
    });
  });
  await new Promise<void>((resolve) => { gitHub.listen(0, '127.0.0.1', resolve); });
  const { port } = gitHub.address() as AddressInfo;
  stops.push(startGitHubConnection({
    connect: (_options, callback) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => callback(null, socket));
      socket.once('error', (error) => callback(error, null));
    },
  }));
  const listeners = new Set<typeof changed>();
  changed = (repositories) => { for (const listener of listeners) listener(repositories); };
  stops.push(setGitHubLocalState({
    current: () => true,
    onChange: (listener: typeof changed) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  } as unknown as GitHubLocalState));
  stops.push(await startGitHubSocket());
});
afterEach(async () => {
  forgetAgentReadsForTests();
  gitHub.closeAllConnections();
  for (const stop of stops.reverse()) await stop();
  await new Promise((resolve) => { gitHub.close(resolve); });
  await flushLedgerWrites();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('equal reads', () => {
  it('sends the same read of three agents once, with the login of the gh user, and writes one ledger line', async () => {
    let finish = () => undefined as unknown;
    handle = (_request, response) => { finish = () => response.writeHead(200, { etag: '"a"', link: '<x>; rel="next"', 'x-ratelimit-remaining': '7' }).end('{"full":true}'); };
    const all = Promise.all(['agent-pan-1', 'agent-pan-2', 'agent-pan-3'].map((agent) => ask('/repos/O/R/pulls/7', { agent })));
    await eventually(() => { expect(received).toHaveLength(1); });
    finish();
    for (const answer of await all) expect(answer).toMatchObject({ status: 200, body: '{"full":true}', headers: { etag: '"a"', link: '<x>; rel="next"' } });
    expect(received).toHaveLength(1);
    expect(received[0]!.headers.authorization).toBe('Bearer gho_made-up');
    await flushLedgerWrites();
    const lines = readLedgerWindow(now).filter(({ kind }) => kind === 'call');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ caller: 'agent', pool: 'user', bucket: 'rest', op: 'GET repos/:o/:r/pulls/:n', outcome: 'ok', remaining: 7 });
    expect(lines[0]!.agent).toMatch(/^agent-pan-[123]$/);
  });

  it('gives a kept answer with its age, for 30 s', async () => {
    expect((await ask('/repos/O/R')).body).toBe('{"answer":1}');
    expect(existsSync(askedAgeFile('agent-pan-1'))).toBe(false);
    now += 12_000;
    expect((await ask('/repos/O/R', { agent: 'agent-pan-2' })).body).toBe('{"answer":1}');
    expect(readFileSync(askedAgeFile('agent-pan-2'), 'utf-8')).toBe('12\n');
    now += 18_000;
    expect((await ask('/repos/O/R')).body).toBe('{"answer":2}');
  });

  it('tells reads apart by path, body and what they accept', async () => {
    await ask('/repos/O/R');
    await ask('/repos/O/R?page=2');
    await ask('/repos/O/R', { headers: { accept: 'text/plain' } });
    await ask('/graphql', query('query{a}'));
    await ask('/graphql', query('query{b}'));
    expect(received).toHaveLength(5);
  });

  it('gives no answer from before a change of its repository', async () => {
    const ofRepository = [['/repos/o/r/pulls'], ['/graphql', query('query{a}')], ['/graphql', query('query{b}', { owner: 'O', name: 'R' })]] as const;
    const ofAny = ['/graphql', query('query{search}', {})] as const;
    const askAll = async () => { for (const [path, options] of [...ofRepository, ofAny]) await ask(path, options); };
    await askAll();
    now += 1_000;
    await askAll();
    expect(received).toHaveLength(4);
    changed(['X/Y']);
    now += 1_000;
    await askAll();
    expect(received).toHaveLength(5);
    changed(['O/R']);
    now += 1_000;
    await askAll();
    expect(received).toHaveLength(9);
  });

  it('does not join a read that was sent before a change', async () => {
    const waiting: ServerResponse[] = [];
    handle = (_request, response) => { waiting.push(response); };
    const before = ask('/repos/O/R');
    await eventually(() => { expect(waiting).toHaveLength(1); });
    changed(['O/R']);
    now += 1_000;
    const after = ask('/repos/O/R');
    await eventually(() => { expect(waiting).toHaveLength(2); });
    waiting[0]!.end('old');
    expect((await before).body).toBe('old');
    waiting[1]!.end('new');
    expect((await after).body).toBe('new');
    expect((await ask('/repos/O/R')).body).toBe('new');
  });

  it('never gives a kept answer to an agent that says fresh', async () => {
    await ask('/repos/O/R');
    expect((await ask('/repos/O/R', { mode: 'fresh' })).body).toBe('{"answer":2}');
    expect(received).toHaveLength(2);
  });

  it('keeps no failure, nothing above 1 MB, and nothing when nobody tells of changes', async () => {
    handle = (_request, response) => { response.writeHead(404).end('{"message":"Not Found"}'); };
    for (const _ of [1, 2]) expect(await ask('/repos/O/none')).toMatchObject({ status: 404, body: '{"message":"Not Found"}' });
    handle = (_request, response) => { response.end('x'.repeat(1024 * 1024 + 1)); };
    for (const _ of [1, 2]) await ask('/repos/O/large');
    expect(received).toHaveLength(4);
    stops.push(setGitHubLocalState({ current: () => true, onChange: () => () => undefined } as unknown as GitHubLocalState));
    (stops.pop() as () => void)();
    for (const _ of [1, 2]) await ask('/repos/O/R');
    expect(received).toHaveLength(6);
  });

  it('keeps what gh asks about the features of GitHub for a day, without an age', async () => {
    const features = { ...query('query{__type}', {}), headers: { 'gh-feature-detection': 'true' } };
    await ask('/graphql', features);
    changed(['O/R']);
    now += 23 * 60 * 60_000;
    await ask('/graphql', { ...features, mode: 'fresh' });
    expect(received).toHaveLength(1);
    expect(existsSync(askedAgeFile('agent-pan-1'))).toBe(false);
    now += 60 * 60_000;
    await ask('/graphql', features);
    expect(received).toHaveLength(2);
  });
});

describe('what gh must ask itself', () => {
  it.each<[string, string, Asked]>([
    ['a mutation', '/graphql', query('mutation{closeIssue}')],
    ['a mutation behind a fragment', '/graphql', query('fragment F on Issue{id} mutation M{closeIssue}')],
    ['a body that is no question', '/graphql', { method: 'POST', body: [] }],
    ['a POST', '/repos/O/R/issues', { method: 'POST', body: { title: 'x' } }],
    ['a PATCH', '/repos/O/R', { method: 'PATCH', body: {} }],
    ['a DELETE', '/repos/O/R', { method: 'DELETE' }],
    ['another host', '/a', { headers: { host: 'uploads.github.com' } }],
    ['a real token', '/repos/O/R', { headers: { authorization: 'token gho_other' } }],
    ['an agent id that is no file name', '/repos/O/R', { agent: '../../a' }],
  ])('refuses %s and sends nothing', async (_name, path, options) => {
    expect(await ask(path, options)).toMatchObject(refused);
    expect(received).toEqual([]);
  });

  it('refuses without a login of gh, and forgets a login that GitHub refuses', async () => {
    user.token = null;
    expect(await ask('/repos/O/R')).toMatchObject(refused);
    expect(received).toEqual([]);
    user.token = 'gho_old';
    handle = (_request, response) => { response.writeHead(401).end('{}'); };
    expect(await ask('/repos/O/R')).toMatchObject(refused);
    expect(user.forgotten).toBe(1);
  });

  it('refuses when GitHub does not answer', async () => {
    handle = (request) => { request.socket.destroy(); };
    expect(await ask('/repos/O/R')).toMatchObject(refused);
  });

  it('hands a redirect to gh as it is', async () => {
    handle = (_request, response) => { response.writeHead(302, { location: 'https://elsewhere.example/log' }).end(); };
    expect(await ask('/repos/O/R/zipball')).toMatchObject({ status: 302, headers: { location: 'https://elsewhere.example/log' } });
    expect(received).toHaveLength(1);
  });
});
