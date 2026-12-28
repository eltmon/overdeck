/**
 * PAN-7439: the dashboard server, its Deacon and three agents ask GitHub at the same time, and it sees at most two
 * connections open at once. A local HTTP server stands in for GitHub. The sockets, the local door and the agents' `gh`
 * shim are real; `gh` itself is a small program that, like the real one, asks the `http_unix_socket` of its configuration.
 *
 * Server and Deacon are two copies of the modules. The undici channels belong to the process, so only the server counts
 * there, as in production, where the Deacon opens no connection to GitHub.
 */
import { execFile, execFileSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NetworkLane } from '../../src/lib/network/network-call.js';
import { eventually } from '../helpers/eventually.js';

vi.mock('../../src/lib/github-quota/user-token.js', () => ({ getGhUserToken: async () => 'gho_made-up', noteGhTokenRefused: () => undefined }));

const HOST = 'api.github.com';
const AGENTS = ['agent-pan-1', 'agent-pan-2', 'agent-pan-3'];

/** `gh api <path>`, and with `-f` a write. Without a socket it asks the made-up GitHub itself. */
const GH = `#!${process.execPath}
if (process.argv[2] === 'alias') process.exit(0);
const fs = require('node:fs'), http = require('node:http');
const config = process.env.GH_CONFIG_DIR ? fs.readFileSync(process.env.GH_CONFIG_DIR + '/config.yml', 'utf8') : '';
const socketPath = /^http_unix_socket: "(.*)"$/m.exec(config)?.[1];
const path = '/' + process.argv[3];
const failed = (text) => { process.stderr.write(text + '\\n'); process.exitCode = 1; };
console.log('asked for ' + path);
const request = http.request({
  ...(socketPath ? { socketPath } : { host: '127.0.0.1', port: process.env.GITHUB_PORT }), path, agent: false,
  method: process.argv.includes('-f') ? 'POST' : 'GET', headers: { host: 'api.github.com', authorization: 'token ' + (process.env.GH_TOKEN ?? 'gho_direct') },
}, (response) => {
  let body = '';
  response.on('data', (part) => { body += part; });
  response.on('error', () => failed('unexpected EOF'));
  response.on('end', () => (response.statusCode === 200 ? console.log(body) : failed('HTTP ' + response.statusCode + ': ' + body)));
});
request.on('error', () => failed('Get "https://api.github.com' + path + '": EOF'));
request.end();
`;

let home: string;
let gitHub: Server;
let port: number;
let handle: (request: IncomingMessage, response: ServerResponse) => void;
let received: string[];
let direct: string[];
let accepted: number;
let open: Set<Socket>;
let mostOpen: number;
let toGitHub: Set<Socket>;
let stops: Array<() => unknown>;

async function newProcess() {
  vi.resetModules();
  const [door, network, connection, socket, client, budget, link] = await Promise.all([
    import('../../src/lib/github-quota/github-door.js'), import('../../src/lib/network/network-call.js'), import('../../src/lib/github-quota/connection.js'),
    import('../../src/dashboard/server/github-socket.js'), import('../../src/lib/github-quota/local-door-client.js'),
    import('../../src/lib/github-quota/budget.js'), import('../../src/lib/github-quota/budget-link.js'),
  ]);
  const read = (path: string, lane: NetworkLane) => network.withNetworkLane(lane, () => door.gitHubNetworkCall({ caller: 'other', write: false }, async () => {
    const response = await door.gitHubFetch(fetch, `https://${HOST}${path}`, {});
    return response.text();
  }));
  return { ...connection, ...socket, ...client, ...budget, ...link, read };
}

/** `end`: as a process ends, with everything that it has open. */
async function newServer() {
  const server = await newProcess();
  const stopBudget = server.startServerGitHubBudget({ isPeerDashboard: false, startedAt: Date.now() });
  const stopConnection = server.startGitHubConnection({
    connect: (_options, callback) => {
      const socket = connect(port, '127.0.0.1');
      toGitHub.add(socket);
      socket.once('close', () => { toGitHub.delete(socket); });
      socket.once('connect', () => callback(null, socket));
      socket.once('error', (error) => callback(error, null));
    },
  });
  const asking = new Set<Socket>();
  const onRequest = (message: unknown) => {
    const { server: asked, socket } = message as { server: Server; socket: Socket };
    if (typeof asked.address() === 'string') asking.add(socket);
  };
  subscribe('http.server.request.start', onRequest);
  const stopSocket = await server.startGitHubSocket();
  let ended = false;
  const end = async () => {
    if (ended) return;
    ended = true;
    unsubscribe('http.server.request.start', onRequest);
    for (const socket of [...asking, ...toGitHub]) socket.destroy();
    await stopSocket();
    await stopConnection();
    await server.finishServerStart();
    stopBudget();
  };
  stops.push(end);
  return { ...server, end, asking };
}

async function newDeacon(server: Awaited<ReturnType<typeof newServer>>) {
  const deacon = await newProcess();
  // As over IPC. What the Deacon sent, the server told it.
  let hear: (message: unknown) => void = () => undefined;
  deacon.setGitHubBudgetDoor(deacon.deaconBudgetDoor({
    // The limit acts, so the Deacon waits for the answer.
    send: (message) => { server.answerDeaconBudget(server.serverGitHubBudget(), structuredClone(message), (answer) => { queueMicrotask(() => { hear(structuredClone(answer)); }); }); },
    onMessage: (listener) => { hear = listener; },
  }));
  stops.push(deacon.useLocalGitHubDoor('deacon'));
  return deacon;
}

interface Ran { code: number; stdout: string; stderr: string }
/** An agent runs `gh`, through its own shim. */
function gh(agent: string, ...args: string[]): Promise<Ran> {
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_PORT: String(port) };
  for (const name of Object.keys(env)) if (/^GH_|^GITHUB_(?:ENTERPRISE_)?TOKEN$|^OVERDECK_GH_METERED$/.test(name)) delete env[name];
  return new Promise((resolve) => {
    execFile('sh', [join(home, 'agents', agent, 'git-guard', 'gh'), ...args], { cwd: join(home, 'repo'), encoding: 'utf8', env }, (error, stdout, stderr) => {
      resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
    });
  });
}
const full = (path: string): Ran => ({ code: 0, stdout: `asked for ${path}\nanswer to ${path}\n`, stderr: '' });
const answer: typeof handle = (request, response) => { response.end(`answer to ${request.url}`); };

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'gh-one-'));
  vi.stubEnv('OVERDECK_HOME', home);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  [received, direct, accepted, open, mostOpen, toGitHub, stops, handle] = [[], [], 0, new Set(), 0, new Set(), [], answer];
  gitHub = createServer((request, response) => {
    request.resume().once('end', () => {
      received.push(`${request.method} ${request.url}`);
      if (request.headers.authorization === 'token gho_direct') direct.push(`${request.method} ${request.url}`);
      handle(request, response);
    });
  });
  gitHub.on('connection', (socket) => {
    accepted += 1;
    open.add(socket);
    mostOpen = Math.max(mostOpen, open.size);
    socket.once('close', () => { open.delete(socket); });
  });
  await new Promise<void>((resolve) => { gitHub.listen(0, '127.0.0.1', resolve); });
  ({ port } = gitHub.address() as AddressInfo);
  for (const dir of ['bin', 'repo']) mkdirSync(join(home, dir));
  writeFileSync(join(home, 'bin', 'gh'), GH);
  chmodSync(join(home, 'bin', 'gh'), 0o755);
  const { buildGitGuardLines } = await import('../../src/lib/launcher-git-guard.js');
  for (const agent of AGENTS) {
    execFileSync('bash', ['-ec', buildGitGuardLines(agent, join(home, 'repo'), 'default', 'work').join('\n')], {
      cwd: home, stdio: 'ignore', env: { ...process.env, PATH: `${join(home, 'bin')}:${process.env.PATH ?? ''}` },
    });
  }
});
afterEach(async () => {
  gitHub.closeAllConnections();
  for (const stop of stops.reverse()) await stop();
  await new Promise((resolve) => { gitHub.close(resolve); });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('server, Deacon and agents', () => {
  it('have at most two connections open at once, and the start report counts what GitHub accepted', async () => {
    const server = await newServer();
    const deacon = await newDeacon(server);
    handle = (request, response) => { setImmediate(() => { answer(request, response); }); };
    const lanes: NetworkLane[] = ['foreground', 'pulse', 'background'];
    // As many as the limit for looks lets through in the first minute, with one left for later.
    const paths = Array.from({ length: 14 }, (_, i) => `/start/${i}`);
    const [starts, agents] = await Promise.all([
      Promise.all(paths.map((path, i) => (i % 2 ? server : deacon).read(path, lanes[i % 3]!))),
      Promise.all(AGENTS.map(async (agent) => [await gh(agent, 'api', 'repos/o/shared'), await gh(agent, 'api', `repos/o/${agent}`)])),
    ]);
    expect(starts).toEqual(paths.map((path) => `answer to ${path}`));
    expect(agents).toEqual(AGENTS.map((agent) => [full('/repos/o/shared'), full(`/repos/o/${agent}`)]));
    expect(mostOpen).toBeLessThanOrEqual(2);
    expect(direct).toEqual([]);
    expect(server.serverStartReport()).toMatchObject({ connections: accepted, automatic: 14, outsideDoor: 0 });

    // GitHub ends a connection that is quiet for half a minute. The next request opens one more.
    const before = accepted;
    gitHub.closeIdleConnections();
    await eventually(() => { expect([open.size, toGitHub.size]).toEqual([0, 0]); });
    await deacon.read('/later', 'background');
    expect(accepted).toBe(before + 1);
    expect(server.serverStartReport()).toMatchObject({ connections: accepted, automatic: 15 });
    expect(mostOpen).toBeLessThanOrEqual(2);
  });
});

describe('a restart of the server', () => {
  it('while an agent asks: the agent gets one full answer, and the next read goes through the new server', async () => {
    const server = await newServer();
    let isHeld = false;
    handle = () => { isHeld = true; };
    const asked = gh(AGENTS[0]!, 'api', 'repos/o/r');
    await eventually(() => { expect(isHeld).toBe(true); });
    handle = answer;
    await server.end();
    expect(await asked).toEqual(full('/repos/o/r'));
    expect(direct).toEqual(['GET /repos/o/r']);

    await newServer();
    expect(await gh(AGENTS[1]!, 'api', 'repos/o/r')).toEqual(full('/repos/o/r'));
    expect(direct).toHaveLength(1);
  });

  it('while an agent writes: GitHub gets the write once', async () => {
    const server = await newServer();
    let finish = () => undefined as unknown;
    handle = (request, response) => { finish = () => { answer(request, response); }; };
    const wrote = gh(AGENTS[0]!, 'api', 'repos/o/r/issues', '-f', 'title=x');
    await eventually(() => { expect(received).toHaveLength(1); });
    await server.end();
    finish();
    expect(await wrote).toEqual(full('/repos/o/r/issues'));
    expect([received, server.asking.size]).toEqual([['POST /repos/o/r/issues'], 0]);
  });
});

it('fails the write of an agent when GitHub does not answer, and sends it once', async () => {
  await newServer();
  handle = (request) => { request.socket.destroy(); };
  expect((await gh(AGENTS[0]!, 'api', 'repos/o/r/issues', '-f', 'title=x')).code).toBe(1);
  expect(received).toEqual(['POST /repos/o/r/issues']);
});
