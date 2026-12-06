/**
 * PAN-5838 WI-9: `pan machines add-sprite` builds its body from flags and
 * fails readably on a non-201; `pan machines sprite-token --stdin` stores the
 * token 0600 without printing it, and refuses empty stdin or a missing --stdin.
 */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dashboard = vi.hoisted(() => ({ url: '', org: undefined as string | undefined }));
vi.mock('../../../lib/config.js', () => ({
  getDashboardApiUrl: () => dashboard.url,
  loadConfig: async () => ({ remote: dashboard.org ? { enabled: true, sprites: { org: dashboard.org } } : { enabled: true } }),
}));
vi.mock('../../../lib/internal-token.js', () => ({ ensureInternalToken: () => 'test-token', INTERNAL_TOKEN_HEADER: 'x-overdeck-internal-token' }));
vi.mock('../../exit.js', () => ({
  exitCli: async (code: number) => {
    throw new Error(`exit ${code}`);
  },
}));

const { registerMachinesSpritesCommands, runMachinesSpriteToken } = await import('../machines-sprites.js');

let server: Server | null = null;
let home: string;
const originalHome = process.env.OVERDECK_HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-5838-cli-sprites-'));
  process.env.OVERDECK_HOME = home;
  dashboard.org = undefined;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

async function serve(status: number, answer: unknown): Promise<{ received: () => unknown; path: () => string | undefined }> {
  let received: unknown = null;
  let path: string | undefined;
  server = createServer((req, res) => {
    path = req.url;
    let text = '';
    req.on('data', (chunk: Buffer) => { text += chunk.toString(); });
    req.on('end', () => {
      received = JSON.parse(text);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  dashboard.url = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
  return { received: () => received, path: () => path };
}

function program(): Command {
  const root = new Command().exitOverride();
  registerMachinesSpritesCommands(root.command('machines'));
  return root;
}

describe('pan machines add-sprite (PAN-5838 WI-9)', () => {
  it('posts the flags to /api/machines/sprites and prints the Sprite', async () => {
    const answer = {
      link: { label: 'sprite-1a2b3c4d' },
      record: { label: 'sprite-1a2b3c4d', spriteName: 'overdeck-sprite-1a2b3c4d', url: 'https://overdeck-sprite-1a2b3c4d-x.sprites.app' },
      conversation: { environmentId: 'env-1', name: 'conv-1', path: '/conv/@env-1/conv-1' },
    };
    const s = await serve(201, answer);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await program().parseAsync(['machines', 'add-sprite', '--project', 'overdeck', '--message', 'hi', '--model', 'claude-sonnet-5-5'], { from: 'user' });

    expect(s.path()).toBe('/api/machines/sprites');
    expect(s.received()).toEqual({ projectKey: 'overdeck', message: 'hi', model: 'claude-sonnet-5-5' });
    expect(log).toHaveBeenCalledWith('Linked sprite-1a2b3c4d (Sprite overdeck-sprite-1a2b3c4d, https://overdeck-sprite-1a2b3c4d-x.sprites.app)');
    expect(log).toHaveBeenCalledWith(`Open: ${dashboard.url}/conv/@env-1/conv-1`);
  });

  it('prints the JSON answer with --json', async () => {
    const answer = { link: { label: 'sprite-1' }, record: { label: 'sprite-1', spriteName: 'overdeck-sprite-1', url: 'https://x.sprites.app' } };
    await serve(201, answer);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await program().parseAsync(['machines', 'add-sprite', '--json'], { from: 'user' });
    expect(log.mock.calls).toEqual([[JSON.stringify(answer)]]);
  });

  it('prints the server message and exits 1 on a non-201 answer', async () => {
    await serve(409, { error: 'cap-reached', message: 'Remote agent cap reached: 1/1' });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(program().parseAsync(['machines', 'add-sprite', '--project', 'overdeck', '--message', 'hi'], { from: 'user' })).rejects.toThrow('exit 1');
    expect(String(error.mock.calls[0]![0])).toContain('pan machines add-sprite failed: Remote agent cap reached: 1/1');
  });
});

describe('pan machines sprite-token (PAN-5838 WI-9)', () => {
  it('stores the stdin token 0600 for the configured org and never prints it', async () => {
    dashboard.org = 'acme';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await runMachinesSpriteToken({ stdin: true }, { stdin: Readable.from(['tok-', '123\n']) });

    const path = join(home, 'sprite-token.json');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ v: 1, token: 'tok-123', org: 'acme' });
    const printed = log.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(printed).toContain(path);
    expect(printed).not.toContain('tok-123');
  });

  it('exits 1 on empty stdin and writes no file', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(runMachinesSpriteToken({ stdin: true }, { stdin: Readable.from(['  \n']) })).rejects.toThrow('exit 1');
    await expect(stat(join(home, 'sprite-token.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('exits 1 with usage without --stdin and writes no file', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(program().parseAsync(['machines', 'sprite-token'], { from: 'user' })).rejects.toThrow('exit 1');
    expect(String(error.mock.calls[0]![0])).toContain('pan machines sprite-token --stdin');
    await expect(stat(join(home, 'sprite-token.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
