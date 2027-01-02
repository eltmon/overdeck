/** PAN-8467 WI-3: start, end, keep and delete a trial, with real child processes and a stand-in for its server. */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../shutdown/preview.js', () => ({}));

import { trialEnvironment } from '../../../../lib/trial/environment.js';
import { makeTrialFolder, readTrialMark } from '../../../../lib/trial/folder.js';
import { eventually } from '../../../../../tests/helpers/eventually.js';
import { trialProcesses } from '../../../../lib/trial/processes.js';
import { createTrialService, pickTrialPort, TRIAL_DID_NOT_START, type TrialServiceDeps } from '../trial-service.js';

let root: string;
let home: string;
let folder: string;
const PARENT = 'http://localhost:3010';

/** A server that listens, leaves programs behind like Herdr and tmux, and opens the browser of the person. */
const SERVER = `
import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
const leave = (script) => spawn('/bin/sh', ['-c', script], { detached: true, stdio: 'ignore' }).unref();
leave('exec sleep 120');
leave('trap "" TERM; while :; do sleep 0.1; done');
leave('exec xdg-open http://example.test');
writeFileSync(process.env.OVERDECK_HOME + '/env.json', JSON.stringify(process.env));
appendFileSync(process.env.OVERDECK_HOME + '/starts', 'x');
process.on('message', (message) => { if (message === 'trial-end') process.exit(0); });
process.on('disconnect', () => process.exit(0));
createServer((_, answer) => answer.end('trial')).listen(Number(process.env.API_PORT), process.env.HOST, () => process.send('trial-ready'));
`;

function service(server = SERVER, deps: Partial<TrialServiceDeps> = {}) {
  const serverPath = join(root, 'server.mjs');
  writeFileSync(serverPath, server);
  return createTrialService({ overdeckHome: home, serverPath, available: true, askMs: 500, exitMs: 2_000, readyMs: 20_000, ...deps });
}

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  await eventually(async () => { if (!await check()) throw new Error('not yet'); });
}
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

let browserPid = 0;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'trial-service-')));
  home = join(root, 'od');
  folder = join(home, 'trial');
  const bin = join(root, 'bin');
  for (const dir of [home, bin]) mkdirSync(dir);
  // The browser of the person: it lives on, and it must never be a program of the trial.
  writeFileSync(join(bin, 'xdg-open'), `#!/bin/sh\necho $$ > ${root}/browser.new\nmv ${root}/browser.new ${root}/browser\nexec sleep 120\n`);
  chmodSync(join(bin, 'xdg-open'), 0o755);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  vi.stubEnv('ANTHROPIC_API_KEY', 'a key of the person');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  browserPid = 0;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const pid of await trialProcesses(folder)) process.kill(pid, 'SIGKILL');
  if (existsSync(join(root, 'browser'))) browserPid = Number(readFileSync(join(root, 'browser'), 'utf-8'));
  if (browserPid && isAlive(browserPid)) process.kill(browserPid, 'SIGKILL');
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe('a trial', () => {
  it('starts once for two starts at the same time, on this computer only', async () => {
    const trial = service();
    expect(await trial.state()).toEqual({ kind: 'none' });
    const starts = [trial.start(PARENT), trial.start(PARENT)];
    expect(await trial.state()).toEqual({ kind: 'starting' });
    expect(await trial.firstPaint()).toBe('running');
    const [first, second] = await Promise.all(starts);
    expect(first).toEqual(second);
    expect(await trial.start(PARENT)).toEqual(first);
    expect(readFileSync(join(folder, 'od', 'starts'), 'utf-8')).toBe('x');
    const url = first!.kind === 'running' ? first!.url : '';
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(await (await fetch(url)).text()).toBe('trial');
    const env = JSON.parse(readFileSync(join(folder, 'od', 'env.json'), 'utf-8')) as Record<string, string>;
    expect(env).toMatchObject({ HOST: '127.0.0.1', OVERDECK_TRIAL: folder, OVERDECK_TRIAL_PARENT: PARENT });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OVERDECK_TRIAL_CLIPROXY_PORT).not.toBe(env.API_PORT);
    await trial.end();
  }, 30_000);

  it('ends with every program of it, and the browser that it opened lives on', async () => {
    const trial = service();
    await trial.start(PARENT);
    await until(() => existsSync(join(root, 'browser')));
    browserPid = Number(readFileSync(join(root, 'browser'), 'utf-8'));
    await until(async () => (await trialProcesses(folder)).length >= 3);
    writeFileSync(join(folder, 'home', 'page.html'), '');
    const made = { conversations: { names: [], total: 0 }, files: { names: ['page.html'], total: 1 } };
    expect(await trial.end()).toEqual({ kind: 'ended', made });
    expect(await trialProcesses(folder)).toEqual([]);
    expect(isAlive(browserPid)).toBe(true);
    // Another Overdeck process asks the same question, and "Keep it" answers it.
    expect(await service().state()).toEqual({ kind: 'ended', made });
    expect(await service().firstPaint()).toBe('ended');
    expect(await trial.keep()).toEqual({ kind: 'left', made });
    expect(await trial.firstPaint()).toBeNull();
    expect((await trial.start(PARENT)).kind).toBe('running');
    await trial.end();
    expect(await trial.delete()).toEqual({ kind: 'none' });
    expect(readdirSync(home)).toEqual([]);
    expect(await trial.delete()).toEqual({ kind: 'none' });
  }, 30_000);

  it('ends when the person says so in the trial', async () => {
    const trial = service(`${SERVER}\nsetTimeout(() => process.send('trial-end'), 300);`);
    await trial.start(PARENT);
    await until(async () => (await trial.state()).kind === 'ended');
    expect(await trialProcesses(folder)).toEqual([]);
  }, 30_000);

  it('is offered again when its server ended by itself, with nothing left running', async () => {
    const trial = service(`${SERVER}\nsetTimeout(() => process.exit(1), 300);`);
    await trial.start(PARENT);
    await until(async () => (await trial.state()).kind === 'left');
    expect(await trialProcesses(folder)).toEqual([]);
  }, 30_000);
});

describe('a start that fails', () => {
  it.each([
    ['its server ends', 'process.exit(1);', 20_000],
    ['its server is never ready', "import { spawn } from 'node:child_process'; spawn('sleep', ['120'], { detached: true }); setInterval(() => {}, 1000);", 300],
  ])('deletes what it made when %s', async (_, server, readyMs) => {
    const trial = service(server, { readyMs, exitMs: 200 });
    await expect(trial.start(PARENT)).rejects.toThrow(TRIAL_DID_NOT_START);
    expect(await trial.state()).toEqual({ kind: 'none' });
    expect(readdirSync(home)).toEqual([]);
    expect(await trialProcesses(folder)).toEqual([]);
  }, 30_000);

  it('keeps a trial that was there before', async () => {
    await makeTrialFolder(folder);
    const trial = service('process.exit(1);');
    await expect(trial.start(PARENT)).rejects.toThrow(TRIAL_DID_NOT_START);
    expect((await trial.state()).kind).toBe('left');
  }, 30_000);

  it('goes on with a trial that a full disk left without its folders', async () => {
    await makeTrialFolder(folder);
    for (const name of ['home', 'cfg', 'tmp']) rmdirSync(join(folder, name));
    const trial = service();
    expect((await trial.start(PARENT)).kind).toBe('running');
    await trial.end();
  }, 30_000);

  it('never takes the place of a folder that is not a trial', async () => {
    mkdirSync(folder);
    writeFileSync(join(folder, 'photo.png'), '');
    const trial = service();
    await expect(trial.start(PARENT)).rejects.toThrow(TRIAL_DID_NOT_START);
    expect(readdirSync(folder)).toEqual(['photo.png']);
  }, 30_000);

  it('refuses a folder whose socket path would be too long', async () => {
    home = join(root, 'x'.repeat(60));
    mkdirSync(home);
    await expect(service().start(PARENT)).rejects.toThrow(TRIAL_DID_NOT_START);
    expect(readdirSync(home)).toEqual([]);
  }, 30_000);
});

describe('after a crash', () => {
  it('ends the programs of a trial whose Overdeck was killed, and offers it', async () => {
    await makeTrialFolder(folder);
    const port = await pickTrialPort();
    const env = trialEnvironment({ folder, port, cliproxyPort: port + 1, parentUrl: PARENT });
    writeFileSync(join(root, 'server.mjs'), SERVER);
    const parent = spawn(process.execPath, ['-e', `
      const env = ${JSON.stringify(env)};
      require('child_process').spawn(process.execPath, [${JSON.stringify(join(root, 'server.mjs'))}], { env, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      setInterval(() => {}, 1000);`], { stdio: 'ignore' });
    await until(async () => (await trialProcesses(folder)).length >= 3);
    parent.kill('SIGKILL');
    const next = service();
    const recovered = next.recover();
    // Asked while it cleans up: the answer waits for it.
    expect((await next.state()).kind).toBe('left');
    await recovered;
    expect(await trialProcesses(folder)).toEqual([]);
  }, 30_000);

  it('finishes a delete that was interrupted, and never offers it', async () => {
    mkdirSync(join(home, 'trial-deleting-1700000000000', 'od'), { recursive: true });
    const trial = service();
    await trial.recover();
    expect(readdirSync(home)).toEqual([]);
    expect(await trial.state()).toEqual({ kind: 'none' });
  });
});

it('opens no trial where it is not available, and touches none', async () => {
  await makeTrialFolder(folder);
  mkdirSync(join(home, 'trial-deleting-1'));
  const trial = service(SERVER, { available: false });
  await trial.recover();
  expect(await trial.start(PARENT)).toEqual({ kind: 'unavailable' });
  expect(readdirSync(home).sort()).toEqual(['trial', 'trial-deleting-1']);
  expect((await readTrialMark(folder))?.endedAt).toBeNull();
});

it('never takes a port of the person', async () => {
  const offered = [3010, 3011, 8317, 7825, 7830, 7835, 0, 4001, 4002];
  const ask = async () => offered.shift()!;
  expect(await pickTrialPort([4001], ask)).toBe(4002);
  await expect(pickTrialPort([], async () => 3011)).rejects.toThrow('no free port');
});
