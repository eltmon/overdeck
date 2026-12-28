/**
 * PAN-7439: the local door to GitHub with real sockets. A local HTTP server stands in for GitHub. The asker is a second
 * copy of the modules, as the Deacon or a worker is a second process.
 */
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../tests/helpers/eventually.js';
import { writesHaveEnded } from '../../../../tests/helpers/writes-have-ended.js';

vi.mock('../../../lib/github-quota/user-token.js', () => ({ getGhUserToken: async () => 'gho_made-up', noteGhTokenRefused: () => undefined }));

type Handler = (request: IncomingMessage, response: ServerResponse) => void;
const HOST = 'api.github.com';
const realFetch = globalThis.fetch;

let home: string;
let gitHub: Server;
let gitHubPort: number;
let handle: Handler;
let received: Array<{ what: string; headers: IncomingMessage['headers']; body: string }>;
let direct: string[];
let outside: string[];
let open: Set<Socket>;
let mostOpen: number;
let held: Array<() => void>;
const hold: Handler = (_request, response) => { held.push(() => response.end('{}')); };
let stops: Array<() => unknown>;

/** A process of its own: the modules are loaded anew. */
async function newProcess() {
  vi.resetModules();
  const [door, client, network, breaker, failure, wire, connection, socket, runGh, preview, localState, callers, ledger, decision] = await Promise.all([
    import('../../../lib/github-quota/github-door.js'), import('../../../lib/github-quota/local-door-client.js'), import('../../../lib/network/network-call.js'),
    import('../../../lib/network/breaker.js'), import('../../../lib/network/failure.js'), import('../../../lib/network/wire-count.js'),
    import('../../../lib/github-quota/connection.js'), import('../github-socket.js'), import('../../../lib/github-quota/run-gh.js'),
    import('../../../lib/cloister/pr-facts-preview.js'), import('../../../lib/github-state/local-state.js'), import('../../../lib/github-quota/caller-context.js'),
    import('../../../lib/github-quota/ledger.js'), import('../../../lib/github-state/decision-read.js'),
  ]);
  const send = (path: string, init: RequestInit = {}, lane: import('../../../lib/network/network-call.js').NetworkLane = 'foreground') => network.withNetworkLane(lane, () =>
    door.gitHubNetworkCall({ caller: 'other', write: init.method === 'POST', signal: init.signal }, async () => {
      const response = await door.gitHubFetch(fetch, `https://${HOST}${path}`, init);
      return { status: response.status, headers: response.headers, url: response.url, text: await response.text() };
    }));
  return { ...door, ...client, ...network, ...breaker, ...failure, ...wire, ...connection, ...socket, ...runGh, ...preview, ...localState, ...callers, ...ledger, ...decision, send };
}
type Process = Awaited<ReturnType<typeof newProcess>>;

const toGitHub: NonNullable<Parameters<Process['startGitHubConnection']>[0]>['connect'] = (_options, callback) => {
  const socket = connect(gitHubPort, '127.0.0.1');
  socket.once('connect', () => callback(null, socket));
  socket.once('error', (error) => callback(error, null));
};

async function newServer(): Promise<Process & { stopSocket: () => Promise<void> }> {
  const server = await newProcess();
  // As the budget does in the dashboard.
  stops.push(server.startWireCount(HOST, (what) => { outside.push(what); }), server.startGitHubConnection({ connect: toGitHub }));
  const stopSocket = await server.startGitHubSocket();
  stops.push(stopSocket);
  return { ...server, stopSocket };
}
async function newAsker(from: 'deacon' | 'worker' = 'deacon'): Promise<Process> {
  const asker = await newProcess();
  stops.push(asker.useLocalGitHubDoor(from));
  return asker;
}
const socketPath = () => join(home, 'sockets', 'github.sock');

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'gh-door-'));
  vi.stubEnv('OVERDECK_HOME', home);
  [received, direct, outside, held, stops, mostOpen] = [[], [], [], [], [], 0];
  const sockets = new Set<Socket>();
  open = sockets;
  handle = (_request, response) => { response.end('{}'); };
  gitHub = createServer((request, response) => {
    let body = '';
    request.on('data', (part: Buffer) => { body += String(part); });
    request.on('end', () => {
      received.push({ what: `${request.method} ${request.url}`, headers: request.headers, body });
      handle(request, response);
    });
  });
  gitHub.on('connection', (socket) => {
    sockets.add(socket);
    mostOpen = Math.max(mostOpen, sockets.size);
    socket.on('close', () => { sockets.delete(socket); });
  });
  await new Promise<void>((resolve) => { gitHub.listen(0, '127.0.0.1', resolve); });
  gitHubPort = (gitHub.address() as AddressInfo).port;
  // What a process sends itself, over no connection of ours, goes to the same made-up GitHub.
  vi.stubGlobal('fetch', async (input: string, init: RequestInit & { dispatcher?: unknown } = {}) => {
    if (init.dispatcher !== undefined) return realFetch(input, init);
    direct.push(`${init.method ?? 'GET'} ${new URL(input).pathname}`);
    return realFetch(input.replace(`https://${HOST}`, `http://127.0.0.1:${gitHubPort}`), init);
  });
});
afterEach(async () => {
  gitHub.closeAllConnections();
  for (const stop of stops.reverse()) await stop();
  await new Promise((resolve) => { gitHub.close(resolve); });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  // The connections that end here are noted in the ledger.
  await writesHaveEnded();
  rmSync(home, { recursive: true, force: true });
});

describe('one connection for all', () => {
  it('opens at most two connections for a server and a Deacon that ask at the same time', async () => {
    const [server, deacon] = [await newServer(), await newAsker()];
    handle = hold;
    const all = Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? server : deacon).send(`/${i}`, {}, i % 3 ? 'foreground' : 'background')));
    for (let answered = 0; answered < 12; answered += 1) {
      await eventually(() => { expect(held.length).toBeGreaterThan(answered); });
      expect(held.length - answered).toBeLessThanOrEqual(2);
      held[answered]!();
    }
    await all;
    expect(received).toHaveLength(12);
    expect([mostOpen, direct]).toEqual([2, []]);
  });

  it('gives the Deacon the whole answer, with its own token on the way and the count of what was sent', async () => {
    const [, deacon] = [await newServer(), await newAsker()];
    handle = (_request, response) => { response.writeHead(404, { etag: '"a"', link: '<x>; rel="next"', 'x-ratelimit-remaining': '7' }); response.end('{"message":"Not Found"}'); };
    const [first, second] = [deacon.newWireTally(), deacon.newWireTally()];
    const answer = await deacon.withWireTally(first, () => deacon.send('/gone?a=1', { headers: { Authorization: 'Bearer ghs_own', 'If-None-Match': '"b"' } }));
    expect([answer.status, answer.text, answer.url]).toEqual([404, '{"message":"Not Found"}', `https://${HOST}/gone?a=1`]);
    expect(['etag', 'link', 'x-ratelimit-remaining'].map((name) => answer.headers.get(name))).toEqual(['"a"', '<x>; rel="next"', '7']);
    expect(received[0]!.headers).toMatchObject({ authorization: 'Bearer ghs_own', 'if-none-match': '"b"', host: HOST });
    expect(Object.keys(received[0]!.headers).filter((name) => name.startsWith('x-overdeck'))).toEqual([]);
    await deacon.withWireTally(second, () => deacon.send('/again'));
    expect([first, second]).toEqual([{ requests: 0, connections: 0, estimated: false }, { requests: 0, connections: 0, estimated: false }].map((none, i) => ({ ...none, requests: 1, connections: i === 0 ? 1 : 0 })));
  });

  it('writes the ledger line of a call in the Deacon, with the functions that led to it there', async () => {
    const [, deacon] = [await newServer(), await newAsker()];
    deacon.answerGhApiReadsInProcess();
    const lookForMergedIssues = async () => {
      const { stdout } = await deacon.runGh(['api', 'repos/o/r/pulls/1'], { caller: 'close-out' });
      return stdout;
    };
    expect(await lookForMergedIssues()).toBe('{}');
    await deacon.flushLedgerWrites();
    const dir = join(home, 'github-quota');
    const lines = readdirSync(dir).filter((name) => name.startsWith('ledger-')).flatMap((name) => readFileSync(join(dir, name), 'utf-8').trim().split('\n').map((line) => JSON.parse(line) as { caller: string; at?: string }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ caller: 'close-out', at: expect.stringContaining('lookForMergedIssues') });
  });

  it('unpacks nothing twice: a packed answer arrives readable', async () => {
    const [, deacon] = [await newServer(), await newAsker()];
    const { gzipSync } = await import('node:zlib');
    handle = (_request, response) => { response.writeHead(200, { 'content-encoding': 'gzip' }); response.end(gzipSync('{"packed":true}')); };
    expect((await deacon.send('/packed')).text).toBe('{"packed":true}');
  });

  it('lets a request go when the Deacon gives it up', async () => {
    const [server, deacon] = [await newServer(), await newAsker()];
    handle = hold;
    const leave = new AbortController();
    const given = deacon.send('/slow', { signal: leave.signal });
    await eventually(() => { expect(held).toHaveLength(1); });
    const [socket] = open;
    leave.abort();
    await expect(given).rejects.toThrow('aborted');
    await eventually(() => { expect(server.networkLoad(HOST)).toEqual({ running: 0, waiting: 0 }); });
    await eventually(() => { expect(open.has(socket!)).toBe(false); });
    // The Deacon has no answer to read the count from, so the server counts it.
    expect(outside.filter((what) => what === 'request')).toHaveLength(1);
  });
});

describe('what the server did not send', () => {
  it('keeps the breaker of the Deacon closed, and gives the reason of the server', async () => {
    const [server, deacon] = [await newServer(), await newAsker()];
    for (let i = 0; i < 3; i += 1) server.noteUnreachable(HOST);
    for (let i = 0; i < 4; i += 1) {
      await expect(deacon.send('/a', {}, 'background')).rejects.toMatchObject({ name: 'NetworkPausedError', reason: 'offline', until: new Date(server.hostOutage(HOST)!.retryAt).toISOString() });
    }
    deacon.answerGhApiReadsInProcess();
    for (const args of [['api', 'repos/o/r'], ['pr', 'view', '1', '--repo', 'o/r', '--json', 'state']]) {
      await expect(deacon.withNetworkLane('background', () => deacon.runGh(args, { caller: 'close-out' }))).rejects.toMatchObject({ name: 'NetworkPausedError', reason: 'offline' });
    }
    expect(deacon.hostReachability(HOST)).toBe('online');
    expect([received, direct]).toEqual([[], []]);
  });

  it('gives up a turn that does not come within 20 seconds', async () => {
    const [server, deacon] = [await newServer(), await newAsker()];
    handle = hold;
    const live = [server.send('/1'), server.send('/2')];
    await eventually(() => { expect(held).toHaveLength(2); });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const waiting = expect(deacon.send('/3')).rejects.toMatchObject({ name: 'NetworkPausedError', reason: 'busy' });
    await eventually(() => { expect(server.networkLoad(HOST).waiting).toBe(1); }, { advanceFakeTimers: false });
    await vi.advanceTimersByTimeAsync(20_000);
    await waiting;
    vi.useRealTimers();
    expect(deacon.hostReachability(HOST)).toBe('online');
    for (const answer of held) answer();
    await Promise.all(live);
    expect(received.map(({ what }) => what).sort()).toEqual(['GET /1', 'GET /2']);
  });

  it.each([10_000, 15_000])('tells an asker with a limit of %i ms before that limit ends, so it never counts as silence', async (timeout) => {
    const [server, deacon] = [await newServer(), await newAsker()];
    deacon.answerGhApiReadsInProcess();
    handle = hold;
    const live = [server.send('/1'), server.send('/2')];
    await eventually(() => { expect(held).toHaveLength(2); });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const waiting = expect(deacon.runGh(['api', 'repos/o/r/issues/3'], { fallbackCaller: 'lifecycle', timeout })).rejects.toMatchObject({ name: 'NetworkPausedError', reason: 'busy' });
    await eventually(() => { expect(server.networkLoad(HOST).waiting).toBe(1); }, { advanceFakeTimers: false });
    // GitHub keeps half of the limit for its answer.
    await vi.advanceTimersByTimeAsync(timeout / 2);
    await eventually(() => { expect(server.networkLoad(HOST).waiting).toBe(0); }, { advanceFakeTimers: false });
    await vi.advanceTimersByTimeAsync(0);
    await waiting;
    vi.useRealTimers();
    expect(deacon.hostReachability(HOST)).toBe('online');
    for (const answer of held) answer();
    await Promise.all(live);
    expect(received.map(({ what }) => what).sort()).toEqual(['GET /1', 'GET /2']);
  });
});

describe('what was sent and lost', () => {
  it('is no answer for the Deacon too, and is counted', async () => {
    const [, deacon] = [await newServer(), await newAsker()];
    handle = (request) => { request.socket.destroy(); };
    const tally = deacon.newWireTally();
    const error = await deacon.withWireTally(tally, () => deacon.send('/lost')).catch((caught: unknown) => caught);
    expect(deacon.isConnectionFailure(error)).toBe(true);
    expect([tally.requests, deacon.hostReachability(HOST), direct]).toEqual([1, 'degraded', []]);
  });

  it('sends a POST once when the server ends under it', async () => {
    const [, deacon] = [await newServer(), await newAsker()];
    let door: Server | undefined;
    const onRequest = (message: unknown) => {
      const { server } = message as { server: Server };
      if (server.address() === socketPath()) door = server;
    };
    subscribe('http.server.request.start', onRequest);
    stops.push(() => unsubscribe('http.server.request.start', onRequest));
    // As when its process ends: the sockets close without an answer.
    handle = () => { door!.close(); door!.closeAllConnections(); };
    await expect(deacon.send('/write', { method: 'POST', body: '{"a":1}' })).rejects.toThrow('fetch failed');
    expect(received.map(({ what, body }) => `${what} ${body}`)).toEqual(['POST /write {"a":1}']);
    expect(direct).toEqual([]);
  });
});

describe('without a server', () => {
  it.each(['GET', 'POST'])('a worker sends a %s directly', async (method) => {
    const worker = await newAsker('worker');
    expect((await worker.send('/a', { method, ...(method === 'POST' ? { body: '{}' } : {}) })).status).toBe(200);
    expect(direct).toEqual([`${method} /a`]);
  });

  it('asks directly beside a server that does not know this protocol, but sends no write a second time', async () => {
    const [server, worker] = [await newServer(), await newAsker('worker')];
    await server.stopSocket();
    const other = createServer((_request, response) => { response.writeHead(200).end('something else'); });
    await new Promise<void>((resolve) => { other.listen(socketPath(), resolve); });
    stops.push(() => { other.close(); other.closeAllConnections(); });
    expect((await worker.send('/read')).text).toBe('{}');
    await expect(worker.send('/write', { method: 'POST', body: '{}' })).rejects.toThrow('did not say whether it sent the write');
    expect(direct).toEqual(['GET /read']);
  });

  it('binds nothing in a peer dashboard, and a socket for the owner alone in the primary one', async () => {
    vi.resetModules();
    for (const [path, names] of [
      ['../services/github-quota.js', ['startGitHubQuotaPublisher']], ['../services/github-state-service.js', ['startGitHubStateService']],
      ['../services/project-sleep.js', ['lookAtSleep']], ['../services/check-plan-log.js', ['lookAtCheckPlans']],
      ['../services/pr-state-freshness.js', ['startPrStateFreshness']], ['../services/pr-webhook-freshness.js', ['startPrWebhookFreshness']],
      ['../../../lib/telemetry/github-quota-telemetry.js', ['startGitHubQuotaTelemetry', 'registerGitHubRateLimitedTelemetry']],
    ] as const) vi.doMock(path, () => Object.fromEntries(names.map((name) => [name, () => () => undefined])));
    const { startGitHubQuotaServices } = await import('../services/github-quota-services.js');
    const stopPeer = startGitHubQuotaServices({ isPeerDashboard: true });
    const stopPrimary = startGitHubQuotaServices({ isPeerDashboard: false });
    await eventually(() => { expect(statSync(socketPath()).mode & 0o777).toBe(0o600); });
    stopPrimary();
    await eventually(() => { expect(existsSync(socketPath())).toBe(false); });
    stopPeer();
    startGitHubQuotaServices({ isPeerDashboard: true })();
    expect(existsSync(socketPath())).toBe(false);
  });
});

describe('looks at pull requests', () => {
  const pullRequest = (updatedAt: string) => ({
    key: { host: 'github.com', repository: 'O/R', number: 7 }, state: 'open', isDraft: false, title: 'PR', headBranch: 'feature/pan-7', fromFork: false, headSha: 'a'.repeat(40), baseBranch: 'main',
    mergeable: true, reviewDecision: null, checksRead: true, updatedAt, checks: 'pending', checkRows: [],
  });
  const onGitHub = {
    number: 7, title: 'PR', url: 'https://github.com/O/R/pull/7', state: 'OPEN', isDraft: false, baseRefName: 'main', headRefName: 'feature/pan-7', headRefOid: 'a'.repeat(40), createdAt: '2026-12-26T09:00:00Z',
    updatedAt: '2026-12-26T10:00:00Z', mergedAt: null, reviewDecision: null, mergeable: 'MERGEABLE', isCrossRepository: false, author: { login: 'someone' }, comments: { totalCount: 0, nodes: [] },
    reviews: { totalCount: 0, nodes: [] }, commits: { nodes: [{ commit: { oid: 'a'.repeat(40), committedDate: '2026-12-26T09:30:00Z', authoredDate: '2026-12-26T09:30:00Z', statusCheckRollup: null } }] },
  };
  /** Both processes hear of the change, as they do from the pulse. */
  const change = (processes: Process[], updatedAt: string) => {
    const answer = <T>(value: T) => ({ value, confirmedAt: Date.now(), restored: false });
    for (const each of processes) {
      each.setGitHubLocalState({
        openPullRequests: () => answer([pullRequest(updatedAt)]), finishedPullRequests: () => answer([]), pullRequest: (_: string, number: number) => (number === 7 ? answer(pullRequest(updatedAt)) : null),
        refresh: async () => undefined,
      } as never);
    }
  };

  it('asks GitHub once for a changed pull request that the server and the Deacon both look at', async () => {
    const [server, deacon] = [await newServer(), await newAsker()];
    deacon.setPullRequestLooks(deacon.askServerForLooks);
    handle = (_request, response) => { response.end(JSON.stringify({ data: { p0: { pullRequest: onGitHub }, rateLimit: { cost: 1 } } })); };
    for (const [count, updatedAt] of [[1, '2026-12-26T10:00:00Z'], [2, '2026-12-26T11:00:00Z']] as const) {
      change([server, deacon], updatedAt);
      const [own, asked] = await Promise.all([server.lookedReviews('O/R', 7), deacon.lookedReviews('O/R', 7)]);
      expect(own.headRefOid).toBe('a'.repeat(40));
      expect(asked).toEqual(own);
      expect(received.filter(({ what }) => what === 'POST /graphql')).toHaveLength(count);
    }
    // One that the server does not know is asked for as before, over the same door.
    expect(await deacon.askServerForLooks([{ repository: 'O/R', number: 8 }])).toEqual([null]);
    expect(direct).toEqual([]);
  });

  it('asks GitHub itself when the server gives no looks', async () => {
    const deacon = await newAsker();
    deacon.setPullRequestLooks(deacon.askServerForLooks);
    handle = (_request, response) => { response.end(JSON.stringify({ data: { p0: { pullRequest: onGitHub }, rateLimit: { cost: 1 } } })); };
    change([deacon], '2026-12-26T10:00:00Z');
    expect((await deacon.lookedReviews('O/R', 7)).reviews).toEqual([]);
    expect(direct).toEqual(['POST /graphql']);
  });

  it('never gives a look to a read that guards an action', async () => {
    const [server, deacon] = [await newServer(), await newAsker()];
    deacon.setPullRequestLooks(deacon.askServerForLooks);
    deacon.answerGhApiReadsInProcess();
    change([server, deacon], '2026-12-26T10:00:00Z');
    let head = 'a'.repeat(40);
    handle = (_request, response) => {
      const { query } = JSON.parse(received.at(-1)!.body) as { query: string };
      response.end(JSON.stringify({ data: query.startsWith('query{p0') ? { p0: { pullRequest: onGitHub } } : { repository: { pullRequest: { number: 7, headRefOid: head } } } }));
    };
    await deacon.lookedReviews('O/R', 7);
    for (head of ['b'.repeat(40), 'c'.repeat(40)]) {
      const { stdout } = await deacon.decisionRead({ kind: 'merge', subject: 'PAN-7' }, () => deacon.runGh(['pr', 'view', '7', '--repo', 'O/R', '--json', 'headRefOid'], { caller: 'merge' }));
      expect(JSON.parse(stdout)).toEqual({ headRefOid: head });
    }
    expect([received.length, direct]).toEqual([3, []]);
  });
});
