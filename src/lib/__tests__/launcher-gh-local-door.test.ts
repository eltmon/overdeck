/**
 * PAN-7439: the real `gh` and `git` shims with a small `gh` that, like the real one, sends its request to the
 * `http_unix_socket` of its configuration. Without one it answers itself, which stands for "asks GitHub directly".
 */
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ASK_DIRECTLY, askedAgeFile, gitHubSocketPath } from '../github-quota/local-door-protocol.js';
import { buildGitGuardLines } from '../launcher-git-guard.js';

const AGENT = 'agent-pan-7439';
const GH = `#!${process.execPath}
// The shim asks for the aliases first.
if (process.argv[2] === 'alias') process.exit(0);
const fs = require('node:fs'), http = require('node:http');
const config = process.env.GH_CONFIG_DIR ? fs.readFileSync(process.env.GH_CONFIG_DIR + '/config.yml', 'utf8') : '';
const socketPath = /^http_unix_socket: "(.*)"$/m.exec(config)?.[1];
if (!socketPath) {
  fs.appendFileSync(process.env.DIRECT_LOG, process.argv.slice(2).join(' ') + '\\n');
  console.log('directly');
  process.exit(Number(process.env.DIRECT_EXIT ?? 0));
}
console.log('first part');
const failed = (text) => { process.stderr.write(text + '\\n'); process.exitCode = 1; };
http.get({ socketPath, path: '/repos/o/r', headers: { host: 'api.github.com', authorization: 'token ' + process.env.GH_TOKEN } }, (response) => {
  let body = '';
  response.on('data', (part) => { body += part; });
  response.on('error', () => failed('unexpected EOF'));
  response.on('end', () => {
    if (response.statusCode !== 200) return failed('HTTP ' + response.statusCode + ': ' + body + ' (https://api.github.com/repos/o/r)');
    console.log(body);
    process.stderr.write('a note of gh\\n');
    process.exitCode = Number(response.headers['x-exit'] ?? 0);
  });
}).on('error', (error) => failed(error.code === 'ECONNRESET' ? 'Get "https://api.github.com/repos/o/r": EOF' : 'dial unix ' + socketPath + ': ' + error.code));
`;

let home: string;
let guard: string;
let directLog: string;
let server: Server | null;
let handle: (request: IncomingMessage, response: ServerResponse) => void;
let tokens: string[];

function install(agent: string, role?: 'ship' | 'work'): string {
  execFileSync('bash', ['-ec', buildGitGuardLines(agent, join(home, 'repo'), 'default', role).join('\n')], {
    cwd: home, stdio: 'ignore', env: { ...process.env, PATH: `${join(home, 'bin')}:${process.env.PATH ?? ''}` },
  });
  return join(home, 'agents', agent, 'git-guard');
}

interface Ran { code: number; stdout: string; stderr: string }
const CLEAN = { GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GH_HOST: undefined, GH_REPO: undefined, GH_CONFIG_DIR: undefined, GH_DEBUG: undefined, GH_ENTERPRISE_TOKEN: undefined, GITHUB_ENTERPRISE_TOKEN: undefined, OVERDECK_GH_METERED: undefined };
function run(args: string[], env: NodeJS.ProcessEnv = {}, tool = join(guard, 'gh')): Promise<Ran> {
  return new Promise((resolve) => {
    execFile('sh', [tool, ...args], { cwd: join(home, 'repo'), encoding: 'utf8', env: { ...process.env, ...CLEAN, DIRECT_LOG: directLog, ...env } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
    });
  });
}
const directly = () => (existsSync(directLog) ? readFileSync(directLog, 'utf8').trim().split('\n') : []);
const ledgerLines = () => {
  const dir = join(home, 'github-quota');
  return readdirSync(dir).filter((name) => name.startsWith('ledger-')).flatMap((name) => readFileSync(join(dir, name), 'utf8').trim().split('\n').filter(Boolean));
};
const DIRECT: Ran = { code: 0, stdout: 'directly\n', stderr: '' };
const SERVED: Ran = { code: 0, stdout: 'first part\nanswer\n', stderr: 'a note of gh\n' };

async function serve(): Promise<void> {
  server = createServer((request, response) => {
    tokens.push(request.headers.authorization ?? '');
    handle(request, response);
  });
  await new Promise<void>((resolve) => { server!.listen(gitHubSocketPath()!, resolve); });
}
async function stopServing(): Promise<void> {
  server?.closeAllConnections();
  await new Promise((resolve) => { if (server) server.close(resolve); else resolve(null); });
  server = null;
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'gh-shim-door-'));
  vi.stubEnv('OVERDECK_HOME', home);
  for (const dir of ['bin', 'repo', 'sockets', 'github-quota/asks']) mkdirSync(join(home, dir), { recursive: true });
  writeFileSync(join(home, 'bin', 'gh'), GH);
  chmodSync(join(home, 'bin', 'gh'), 0o755);
  directLog = join(home, 'direct.log');
  guard = install(AGENT, 'work');
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(async () => {
  tokens = [];
  handle = (_request, response) => { response.end('answer'); };
  for (const path of [directLog, join(guard, 'gh-stamps'), join(guard, 'last-write'), askedAgeFile(AGENT)]) rmSync(path, { recursive: true, force: true });
  await serve();
});
afterEach(async () => {
  // Nothing is left of the files that hold the output.
  expect(readdirSync(guard).filter((name) => name.startsWith('gh-out'))).toEqual([]);
  await stopServing();
});

describe('a read of an agent', () => {
  it('gets the whole output of gh from the server, with no ledger line of its own', async () => {
    const before = ledgerLines().length;
    expect(await run(['pr', 'view', '7'])).toEqual(SERVED);
    expect(tokens).toEqual([`token overdeck.${AGENT}.kept`]);
    expect([directly(), ledgerLines().length]).toEqual([[], before]);
  });

  it.each([['issue', 'view', '1'], ['issue', 'list'], ['repo', 'view'], ['release', 'view'], ['release', 'list'], ['label', 'list'], ['pr', 'checks', '1'], ['run', 'view', '1'], ['api', 'repos/o/r'], ['api', 'graphql', '-f', 'query={a}']])('gh %s %s goes to the server', async (...args) => {
    // `release` is refused for agents before anything is asked.
    const ran = await run(args);
    if (args[0] === 'release') expect([ran.code, tokens]).toEqual([1, []]);
    else expect(ran).toEqual(SERVED);
    expect(directly()).toEqual([]);
  });

  it('keeps the exit code of gh', async () => {
    handle = (_request, response) => { response.setHeader('x-exit', '8'); response.end('answer'); };
    expect(await run(['pr', 'checks', '7'])).toEqual({ ...SERVED, code: 8 });
    expect(directly()).toEqual([]);
  });

  it('shows how old a kept answer is, once', async () => {
    handle = (_request, response) => { writeFileSync(askedAgeFile(AGENT), '12\n'); response.end('answer'); };
    expect((await run(['pr', 'view', '7'])).stderr).toBe('a note of gh\nOverdeck: GitHub answered this 12 s ago.\n');
    expect(existsSync(askedAgeFile(AGENT))).toBe(false);
  });
});

describe('what gh asks as before', () => {
  it.each<[string, string[], NodeJS.ProcessEnv?]>([
    ['a write', ['pr', 'comment', '7', '--body', 'x']],
    ['a write with gh api', ['api', 'repos/o/r/issues', '-f', 'title=x']],
    ['a mutation', ['api', 'graphql', '-f', 'query=mutation{a}']],
    ['a log', ['run', 'view', '7', '--log']],
    ['a read that opens a browser', ['pr', 'view', '7', '--web']],
    ['a read that takes its input from stdin', ['api', 'repos/o/r', '-X', 'GET', '--input', '-']],
    ['a call by pan', ['pr', 'view', '7'], { OVERDECK_GH_METERED: '1' }],
    ...['GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'GH_REPO', 'GH_DEBUG', 'GH_ENTERPRISE_TOKEN'].map((name): [string, string[], NodeJS.ProcessEnv] => [`a call with ${name}`, ['pr', 'view', '7'], { [name]: 'x' }]),
  ])('%s', async (_name, args, env) => {
    expect(await run(args, env)).toEqual(DIRECT);
    expect([directly(), tokens]).toEqual([[args.join(' ')], []]);
  });

  it('a call of the merge agent', async () => {
    expect(await run(['pr', 'view', '7'], {}, join(install('agent-pan-7439-ship', 'ship'), 'gh'))).toEqual(DIRECT);
    expect(tokens).toEqual([]);
  });

  it('a call of an agent whose sandbox cannot write the guard directory', async () => {
    chmodSync(guard, 0o555);
    try {
      expect(await run(['pr', 'view', '7'])).toEqual(DIRECT);
    } finally {
      chmodSync(guard, 0o755);
    }
    expect(tokens).toEqual([]);
  });
});

describe('a server that cannot answer', () => {
  it('that is away: one full answer, one ledger line', async () => {
    await stopServing();
    const before = ledgerLines().length;
    expect(await run(['pr', 'view', '7'])).toEqual(DIRECT);
    expect(ledgerLines()).toHaveLength(before + 1);
  });

  it.each<[string, (request: IncomingMessage, response: ServerResponse) => void]>([
    ['that says so', (_request, response) => { response.writeHead(503).end(JSON.stringify({ message: ASK_DIRECTLY })); }],
    ['that dies before it answers', (request) => { request.socket.destroy(); }],
    ['that dies in its answer', (_request, response) => { response.writeHead(200, { 'content-length': '100' }).write('ans', () => { response.destroy(); }); }],
  ])('%s: one full answer', async (_name, answer) => {
    handle = answer;
    expect(await run(['pr', 'view', '7'])).toEqual(DIRECT);
    expect([directly(), tokens.length]).toEqual([['pr view 7'], 1]);
  });

  it('gives the error of GitHub itself to the agent, without a second try', async () => {
    handle = (_request, response) => { response.writeHead(404).end('Not Found'); };
    expect(await run(['pr', 'view', '7'])).toMatchObject({ code: 1, stderr: 'HTTP 404: Not Found (https://api.github.com/repos/o/r)\n' });
    expect(directly()).toEqual([]);
  });
});

describe('after a write', () => {
  const mode = async () => {
    rmSync(join(guard, 'gh-stamps'), { recursive: true, force: true });
    await run(['pr', 'view', '7']);
    return tokens.at(-1)!.split('.').at(-1);
  };

  it.each<[string, string, string[]]>([
    ['gh', 'a comment', ['pr', 'comment', '7', '--body', 'x']],
    ['git', 'a push', ['push', '--dry-run', 'nowhere']],
    ['git', 'a push of pan', ['--git-dir', 'x', 'push', 'origin']],
  ])('%s: %s makes the reads fresh for 15 minutes', async (tool, _name, args) => {
    expect(await mode()).toBe('kept');
    await run(args, {}, join(guard, tool));
    expect(await mode()).toBe('fresh');
    const wroteAt = statSync(join(guard, 'last-write')).mtimeMs;
    const wrote = (minutesAgo: number) => { utimesSync(join(guard, 'last-write'), new Date(wroteAt), new Date(wroteAt - minutesAgo * 60_000)); };
    wrote(14);
    expect(await mode()).toBe('fresh');
    wrote(17);
    expect(await mode()).toBe('kept');
  });

  it('is not said of a log, a commit or a read', async () => {
    await run(['run', 'view', '7', '--log']);
    await run(['status'], {}, join(guard, 'git'));
    expect(await mode()).toBe('kept');
  });
});
