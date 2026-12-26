import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildIsolationPolicy } from '../../agent-isolation/policy.js';
import { createOpenCodeCompanionAdapter } from '../../overdeck/companion-terminal/opencode-adapter.js';
import { buildOpenCodeAcpSpawnInput } from '../opencode.js';
import { openCodeEventRedactor } from '../opencode-event-redactor.js';
import type { AcpSessionRuntimeEvent } from '../session-events.js';
import {
  createOpenCodeServerPassword,
  fetchOpenCodeServer,
  openCodeServerPasswordPath,
  removeOpenCodeServerPassword,
  reserveOpenCodePort,
} from '../opencode-server-auth.js';

const AGENT = 'conv-20261221-0001';
const SESSION = 'ses_abc123';

/**
 * Stands in for OpenCode 1.19.6: `acp` serves on `--port` and requires basic auth
 * only when OPENCODE_SERVER_PASSWORD is set; `attach` authenticates from its environment.
 */
const FAKE_OPENCODE = `#!${process.execPath}
const { createServer } = require('node:http');
const [verb, ...args] = process.argv.slice(2);
const password = process.env.OPENCODE_SERVER_PASSWORD;
const expected = 'Basic ' + Buffer.from((process.env.OPENCODE_SERVER_USERNAME || 'opencode') + ':' + password).toString('base64');
if (verb === 'acp') {
  createServer((req, res) => {
    res.statusCode = password && req.headers.authorization !== expected ? 401 : 200;
    res.end('{}');
  }).listen(Number(args[args.indexOf('--port') + 1]), '127.0.0.1', () => console.log('listening'));
} else {
  fetch(args[0] + '/session/' + args[2], { headers: password ? { authorization: expected } : {} })
    .then((res) => console.log(JSON.stringify({ status: res.status, authenticated: Boolean(password), argv: args })));
}
`;

let home: string;
let binary: string;
const children: ChildProcess[] = [];

function firstLine(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    child.stdout!.on('data', (chunk) => {
      text += String(chunk);
      if (text.includes('\n')) resolve(text.split('\n')[0]!);
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`exited ${code} before a line`)));
  });
}

/** Runs the server the way the host does; `password` undefined is an agent launched before PAN-6256. */
async function startServer(password: string | undefined): Promise<number> {
  const port = await reserveOpenCodePort();
  const { OPENCODE_SERVER_PASSWORD: _password, OPENCODE_SERVER_USERNAME: _username, ...env } = process.env;
  const input = password === undefined
    ? { command: binary, args: ['acp', '--port', String(port)], env }
    : buildOpenCodeAcpSpawnInput({ binaryPath: binary }, home, { mode: 'control-server', version: '1.19.6', server: { port, password } }, env);
  if (password !== undefined) expect(input.args.join(' ')).not.toContain(password);
  const child = spawn(input.command, [...input.args], { env: input.env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  expect(await firstLine(child)).toBe('listening');
  await mkdir(join(home, 'agents', AGENT), { recursive: true });
  await writeFile(join(home, 'agents', AGENT, 'opencode-port'), `${port}\n`);
  await writeFile(join(home, 'agents', AGENT, 'acp-session-id'), `${SESSION}\n`);
  return port;
}

async function attach(): Promise<{ status: number; authenticated: boolean }> {
  const adapter = createOpenCodeCompanionAdapter({ overdeckHome: () => home, resolveBinary: async () => binary });
  const target = await adapter.resolveTarget({ conversationName: '20261221-0001', ownerSession: AGENT, cwd: home, harness: 'opencode' });
  if (!target.ok) throw new Error(`${target.reason}: ${target.message}`);
  const [command, ...args] = target.argv;
  const child = spawn(command!, args, { cwd: target.cwd, stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  return JSON.parse(await firstLine(child));
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'overdeck-opencode-auth-'));
  binary = join(home, 'fake opencode.cjs');
  await writeFile(binary, FAKE_OPENCODE);
  await chmod(binary, 0o755);
});

afterEach(async () => {
  for (const child of children.splice(0)) child.kill();
  await rm(home, { recursive: true, force: true });
});

describe('OpenCode server password (PAN-6256)', () => {
  it('refuses a request with no password or a wrong one, and accepts Overdeck\'s', async () => {
    const password = await createOpenCodeServerPassword(home, AGENT);
    const port = await startServer(password);

    expect((await fetch(`http://127.0.0.1:${port}/session`)).status).toBe(401);
    const wrong = randomBytes(32).toString('hex');
    expect((await fetchOpenCodeServer({ port, password: wrong }, '/session')).status).toBe(401);
    expect((await fetchOpenCodeServer({ port, password }, '/session')).status).toBe(200);
  });

  it('attaches the native client with the recorded password', async () => {
    await startServer(await createOpenCodeServerPassword(home, AGENT));
    expect(await attach()).toMatchObject({ status: 200, authenticated: true });
  });

  it('still attaches to an agent that was running before passwords existed', async () => {
    await startServer(undefined);
    expect(await attach()).toMatchObject({ status: 200, authenticated: false });
  });

  it('records a new 0600 password on every launch, in a 0700 directory', async () => {
    const path = openCodeServerPasswordPath(home, AGENT);
    const first = await createOpenCodeServerPassword(home, AGENT);
    await chmod(path, 0o644);
    const second = await createOpenCodeServerPassword(home, AGENT);
    expect(second).not.toBe(first);
    expect(await readFile(path, 'utf8')).toBe(`${second}\n`);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);

    await removeOpenCodeServerPassword(home, AGENT);
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('redacts a password streamed over several text events, and loses no other text', () => {
    const password = randomBytes(32).toString('hex');
    for (const _tag of ['ContentDelta', 'ThoughtDelta'] as const) {
      const redact = openCodeEventRedactor(password);
      const chunks = ['value: ', password.slice(0, 1), password.slice(1, 40), `${password.slice(40)} done `, password.slice(0, 9)];
      const barrier = { _tag: 'EventStreamBarrier' } as AcpSessionRuntimeEvent;
      const events = [...chunks.map((text) => ({ _tag, text }) as AcpSessionRuntimeEvent), barrier].flatMap(redact);
      expect(events.map((event) => ('text' in event ? event.text : '')).join('')).toBe(`value: <REDACTED> done ${password.slice(0, 9)}`);
      expect(events.at(-1)).toBe(barrier);
    }
  });

  it('files the password where the isolation policy denies every agent', () => {
    for (const kind of ['agent', 'conversation'] as const) {
      const policy = buildIsolationPolicy({
        overdeckHome: home,
        workspace: '/r',
        repoRoots: [],
        gitDirs: [],
        owner: { kind, id: AGENT },
        herdrSessionsDir: '/h',
        tmuxSocketDir: '/t',
        xdgRuntimeDir: '/x',
        allowDocker: false,
        extraAllowWrite: [],
        agentCacheDir: '/c',
        homeSecretPaths: [],
        overdeckSecretPaths: [],
        homeAllowReadPaths: [],
        homeTranscriptPaths: [],
        claudeProjectsDir: '/home/op/.claude/projects',
        ownClaudeProjectDirs: ['/home/op/.claude/projects/-r-ws'],
        projectConfigPaths: [],
      });
      const path = openCodeServerPasswordPath(home, AGENT);
      const covers = (root: string) => path.startsWith(`${root}/`);
      expect(policy.denyRead.some(covers)).toBe(true);
      expect(policy.allowRead.some(covers)).toBe(false);
    }
  });

  it.each(['', '.', '..', '../x', 'a/b'])('refuses the agent id %j', (id) => {
    expect(() => openCodeServerPasswordPath(home, id)).toThrow('Invalid OpenCode agent id');
  });
});
