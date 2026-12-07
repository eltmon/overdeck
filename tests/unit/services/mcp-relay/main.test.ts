import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

/** A failure guard only: no behaviour under test depends on this delay. */
const GUARD_MS = 20_000;
const MAIN = join(process.cwd(), 'services/mcp-relay/src/main.ts');

const children: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill('SIGKILL');
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function startMain(env: Record<string, string>) {
  const guard = new AbortController();
  const timer = setTimeout(() => guard.abort(), GUARD_MS);
  // The flag keeps the test working on Node 22.16-22.17 (engines >=22.16), where type stripping is off by default.
  const child = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', MAIN], {
    env: { PATH: process.env.PATH ?? '', ...env },
    signal: guard.signal,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  child.on('error', () => {});
  let stdout = '';
  let stderr = '';
  const lineWaiters: Array<{
    match: (line: Record<string, unknown>) => boolean;
    resolve: () => void;
    reject: (error: Error) => void;
  }> = [];
  child.stdout!.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
    for (const text of stdout.split('\n')) {
      let line: Record<string, unknown>;
      try {
        line = JSON.parse(text) as Record<string, unknown>;
      } catch {
        continue;
      }
      for (const waiter of [...lineWaiters]) {
        if (!waiter.match(line)) continue;
        lineWaiters.splice(lineWaiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  });
  child.stderr!.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<number | null>((resolve) =>
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      // A wait that can no longer succeed fails now, with the child's output, instead of at the test timeout.
      for (const waiter of lineWaiters.splice(0)) {
        waiter.reject(new Error(`child exited (code ${code}, signal ${signal}) first\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }
      resolve(code);
    }),
  );
  return {
    child,
    exited,
    stdout: () => stdout,
    stderr: () => stderr,
    waitForEvent: (event: string) =>
      new Promise<void>((resolve, reject) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          reject(new Error(`child already exited before "${event}"\nstdout:\n${stdout}\nstderr:\n${stderr}`));
          return;
        }
        lineWaiters.push({ match: (line) => line.event === event, resolve, reject });
      }),
  };
}

describe('main (PAN-5491 W-11)', () => {
  it('exits 1 and names MCP_RELAY_TICKET_KEY when it is missing', async () => {
    const run = startMain({});
    expect(await run.exited).toBe(1);
    expect(run.stderr()).toContain('MCP_RELAY_TICKET_KEY');
  }, 30_000);

  it('logs listening, then shuts down with exit code 0 on SIGTERM', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-relay-main-'));
    dirs.push(dataDir);
    const run = startMain({
      MCP_RELAY_TICKET_KEY: randomBytes(32).toString('base64'),
      MCP_RELAY_PROXY_PROTOCOL: 'off',
      MCP_RELAY_LISTEN_HOST: '127.0.0.1',
      MCP_RELAY_LISTEN_PORT: '0',
      MCP_RELAY_DATA_DIR: dataDir,
      MCP_RELAY_ACME_DIRECTORY: 'https://127.0.0.1:9/directory',
    });
    await run.waitForEvent('listening');
    const shutdownLogged = run.waitForEvent('shutdown');
    run.child.kill('SIGTERM');
    await shutdownLogged;
    expect(await run.exited).toBe(0);
    expect(run.stdout()).toContain('"event":"shutdown"');
  }, 30_000);
});

describe('main with the gateway (PAN-6243)', () => {
  it('exits 1 with the MCP_GATEWAY_KEY problem line when the gateway key is bad', async () => {
    const run = startMain({
      MCP_RELAY_TICKET_KEY: randomBytes(32).toString('base64'),
      MCP_GATEWAY_HOSTNAME: 'mcp.overdeck.ai',
      MCP_GATEWAY_KEY: randomBytes(16).toString('base64'),
      MCP_GATEWAY_SECRET: randomBytes(32).toString('base64'),
    });
    expect(await run.exited).toBe(1);
    expect(run.stderr()).toBe('mcp-relay: MCP_GATEWAY_KEY must be 32 random bytes in standard base64\n');
  }, 30_000);

  it('starts with the gateway configured and shuts down cleanly', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcp-relay-main-gateway-'));
    dirs.push(dataDir);
    const run = startMain({
      MCP_RELAY_TICKET_KEY: randomBytes(32).toString('base64'),
      MCP_RELAY_PROXY_PROTOCOL: 'off',
      MCP_RELAY_LISTEN_HOST: '127.0.0.1',
      MCP_RELAY_LISTEN_PORT: '0',
      MCP_RELAY_DATA_DIR: dataDir,
      MCP_RELAY_ACME_DIRECTORY: 'https://127.0.0.1:9/directory',
      MCP_GATEWAY_HOSTNAME: 'mcp.overdeck.ai',
      MCP_GATEWAY_KEY: randomBytes(32).toString('base64'),
      MCP_GATEWAY_SECRET: randomBytes(32).toString('base64'),
    });
    await run.waitForEvent('listening');
    const shutdownLogged = run.waitForEvent('shutdown');
    run.child.kill('SIGTERM');
    await shutdownLogged;
    expect(await run.exited).toBe(0);
  }, 30_000);
});
