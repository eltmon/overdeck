/**
 * PAN-6907: proves against the built CLI, through a real pipe, that queued output
 * reaches a slow reader whole, a reader that closes early gets no error text, and
 * both hold for a forwarded verb and for Commander help/usage-error output behind
 * unrelated padding. Needs `dist/`: run `npm run build:cli` first in a workspace
 * that has none, as `tests/unit/cli/startup-lazy-load.test.ts` does.
 *
 * The slow-reader pause/resume is a real yield driven by actual child-process I/O
 * (docs/TESTING.md "Real-time waits"), not a decision point: fake timers cannot
 * drive a child process, and the delay never decides a test's outcome.
 */
import { describe, expect, it } from 'vitest';
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '../../..');
const CLI_PATH = join(ROOT, 'dist/cli/index.js');

/** A cold CLI start can take seconds on a loaded CI runner (PAN-4032). */
const CLI_SPAWN_TIMEOUT_MS = 30_000;

const LANE_COUNT = 4_000;
const LANE_PADDING_LEN = 1_000;
const FORWARDED_STDOUT_BYTES = 3 * 1024 * 1024;
const PADDING_LINE = `${'p'.repeat(1023)}\n`;
const PADDING_REPEATS = 2_048;
const PADDING = PADDING_LINE.repeat(PADDING_REPEATS);
const PADDING_PRELOAD = `data:text/javascript,${encodeURIComponent(
  `process.stdout.write(${JSON.stringify(PADDING_LINE)}.repeat(${PADDING_REPEATS}));`,
)}`;

function buildLanes(): unknown[] {
  const lanes: unknown[] = [];
  for (let i = 0; i < LANE_COUNT; i++) {
    lanes.push({ name: `lane-${i}`, padding: 'x'.repeat(LANE_PADDING_LEN) });
  }
  return lanes;
}

interface Fixture {
  server: Server;
  url: string;
  close: () => Promise<void>;
}

/** A local dashboard fixture: GET /api/lanes for the real lane-list path, POST /api/self/cli for forwarding. */
function startFixtureServer(lanes: unknown[], forwarded: { stdout: string; stderr: string; exitCode: number }): Promise<Fixture> {
  const lanesBody = JSON.stringify({ lanes });
  const forwardedBody = JSON.stringify({ status: 'done', ...forwarded });
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url?.startsWith('/api/lanes')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(lanesBody);
      return;
    }
    if (req.method === 'POST' && req.url === '/api/self/cli') {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(forwardedBody);
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') { reject(new Error('no port')); return; }
      resolve({
        server,
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

interface CliFixture {
  dir: string;
  env: NodeJS.ProcessEnv;
}

function cliFixture(dashboardUrl: string): CliFixture {
  const dir = mkdtempSync(join(tmpdir(), 'pan-6907-pipe-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir,
    OVERDECK_HOME: dir,
    OVERDECK_DASHBOARD_URL: dashboardUrl,
    OVERDECK_TELEMETRY: '0',
    OVERDECK_AGENT_TOKEN_FILE: '',
  };
  delete env.OVERDECK_DASHBOARD_SOCKET;
  delete env.HTTP_PROXY;
  delete env.http_proxy;
  return { dir, env };
}

function spawnCli(args: string[], env: NodeJS.ProcessEnv, preload?: string): ChildProcessWithoutNullStreams {
  const nodeArgs = [...(preload ? ['--import', preload] : []), CLI_PATH, ...args];
  return spawn(process.execPath, nodeArgs, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Collects a stream's bytes, pausing after each chunk and resuming 2ms later: real back pressure, not a decision point. */
function collectSlow(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      stream.pause();
      setTimeout(() => stream.resume(), 2);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function waitClose(child: ChildProcessWithoutNullStreams): Promise<number | null> {
  return new Promise((resolve) => child.on('close', (code) => resolve(code)));
}

describe('pan output through a pipe (PAN-6907)', () => {
  it('delivers lane list --json whole to a slow reader and exits 0', async () => {
    const lanes = buildLanes();
    const fixture = await startFixtureServer(lanes, { stdout: '', stderr: '', exitCode: 0 });
    const { dir, env } = cliFixture(fixture.url);
    try {
      const child = spawnCli(['lane', 'list', '--json'], env);
      const [stdout, stderr, code] = await Promise.all([
        collectSlow(child.stdout),
        collect(child.stderr),
        waitClose(child),
      ]);

      const expected = Buffer.from(`${JSON.stringify(lanes, null, 2)}\n`, 'utf-8');
      expect(stdout.equals(expected)).toBe(true);
      expect(stderr.toString('utf-8')).toBe('');
      expect(code).toBe(0);
    } finally {
      await fixture.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, CLI_SPAWN_TIMEOUT_MS);

  it('prints no error text and exits 0 when the reader closes after the first chunk', async () => {
    const lanes = buildLanes();
    const fixture = await startFixtureServer(lanes, { stdout: '', stderr: '', exitCode: 0 });
    const { dir, env } = cliFixture(fixture.url);
    try {
      const child = spawnCli(['lane', 'list', '--json'], env);
      let closed = false;
      child.stdout.on('data', () => {
        if (closed) return;
        closed = true;
        child.stdout.destroy();
      });
      const [stderr, code] = await Promise.all([collect(child.stderr), waitClose(child)]);

      expect(stderr.toString('utf-8')).toBe('');
      expect(code).toBe(0);
    } finally {
      await fixture.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, CLI_SPAWN_TIMEOUT_MS);

  it('delivers a forwarded verb\'s 3 MiB to a slow reader and exits with its code', async () => {
    const forwardedStdout = 'q'.repeat(FORWARDED_STDOUT_BYTES);
    const fixture = await startFixtureServer([], { stdout: forwardedStdout, stderr: '', exitCode: 3 });
    const { dir, env } = cliFixture(fixture.url);
    const tokenFile = join(dir, 'agent-token');
    writeFileSync(tokenFile, `odk_${'a'.repeat(64)}`);
    env.OVERDECK_AGENT_TOKEN_FILE = tokenFile;
    try {
      const child = spawnCli(['lane', 'list', '--json'], env);
      const [stdout, stderr, code] = await Promise.all([
        collectSlow(child.stdout),
        collect(child.stderr),
        waitClose(child),
      ]);

      expect(stdout.toString('utf-8')).toBe(forwardedStdout);
      expect(stderr.toString('utf-8')).toBe('');
      expect(code).toBe(3);
    } finally {
      await fixture.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, CLI_SPAWN_TIMEOUT_MS);

  it('delivers padding and the whole help text, then exits 0', async () => {
    const fixture = await startFixtureServer([], { stdout: '', stderr: '', exitCode: 0 });
    const { dir, env } = cliFixture(fixture.url);
    try {
      const child = spawnCli(['memory', '--help'], env, PADDING_PRELOAD);
      const [stdout, stderr, code] = await Promise.all([
        collectSlow(child.stdout),
        collect(child.stderr),
        waitClose(child),
      ]);

      const text = stdout.toString('utf-8');
      expect(text.startsWith(PADDING)).toBe(true);
      expect(text).toContain('Usage: ');
      expect(text.endsWith('\n')).toBe(true);
      expect(stderr.toString('utf-8')).toBe('');
      expect(code).toBe(0);
    } finally {
      await fixture.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, CLI_SPAWN_TIMEOUT_MS);

  it('delivers padding whole before an unknown-command error, then exits 1', async () => {
    const fixture = await startFixtureServer([], { stdout: '', stderr: '', exitCode: 0 });
    const { dir, env } = cliFixture(fixture.url);
    try {
      const child = spawnCli(['lane', 'nope'], env, PADDING_PRELOAD);
      const [stdout, stderr, code] = await Promise.all([
        collectSlow(child.stdout),
        collect(child.stderr),
        waitClose(child),
      ]);

      expect(stdout.toString('utf-8')).toBe(PADDING);
      expect(stderr.toString('utf-8')).toContain('unknown command');
      expect(code).toBe(1);
    } finally {
      await fixture.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, CLI_SPAWN_TIMEOUT_MS);
});
