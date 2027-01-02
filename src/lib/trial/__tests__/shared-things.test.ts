/** PAN-8467 WI-2: what a trial shares with the computer, and that it leaves it alone. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { throwOnCommanderExit } from '../../../cli/commander-exit.js';
import { refuseCommandsInTrial } from '../../../cli/trial-refusal.js';
import { isAccessFile } from '../../access-files.js';
import { checkAgySignIn } from '../../antigravity-auth.js';
import { readClaudeStatus } from '../../claude-code/sign-in-status.js';
import { loadConfigNoMigration } from '../../config-yaml.js';
import { checkGhLogin, resetFirstRunCheckMemo } from '../../first-run-checks.js';
import { ensureOpenKnowledge } from '../../installers/open-knowledge.js';
import { ensureOpenAICompatibleProxyRunning } from '../../openai-compatible-proxy.js';
import { mirrorProjectSkills } from '../../sync.js';
import { readSyncInputStatus } from '../../sync-startup-gate.js';
import { getTtsDaemonStatus, setTtsDaemonPlaybackVolume, startTtsDaemon, stopTtsDaemonPlayback } from '../../tts-daemon.js';
import { resolveAndSpeak } from '../../tts-speak.js';
import { trialLayout } from '../identity.js';
import { COMMANDS_REFUSED_IN_TRIAL, signInBelongsToComputer, TRIAL_CANNOT_SHOW } from '../shared-things.js';
import { makeTrial } from './trial-fixture.js';

let trial: ReturnType<typeof makeTrial>;

beforeEach(() => {
  trial = makeTrial();
  for (const [name, value] of Object.entries(trial.env)) vi.stubEnv(name, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(trial.root, { recursive: true, force: true });
});

/** The same process, when it is no trial. */
const leaveTrial = () => vi.stubEnv('OVERDECK_TRIAL', '');

describe('the sign-ins that belong to the computer', () => {
  it.each([
    ['agy', true, true, true],
    ['gh', true, true, true],
    ['claude', false, true, false],
    ['codex', false, false, false],
    ['grok', false, false, false],
    ['pi', false, false, false],
  ] as const)('%s: linux %s, macOS %s, windows %s', (program, linux, mac, windows) => {
    expect([signInBelongsToComputer(program, 'linux'), signInBelongsToComputer(program, 'darwin'), signInBelongsToComputer(program, 'win32')])
      .toEqual([linux, mac, windows]);
  });

  /** A program that says yes to everything and writes down what it was asked. */
  function yesProgram(name: string): { path: string; asked: () => string[] } {
    const path = join(trial.root, name);
    writeFileSync(path, `#!/bin/sh\necho "$*" >> '${path}.log'\necho '{"loggedIn":true}'\n`, { mode: 0o755 });
    return { path, asked: () => readdirSync(trial.root).filter((entry) => entry === `${name}.log`) };
  }

  it('reads Google as signed out, without a run of its program', async () => {
    const agy = yesProgram('agy');
    expect(await checkAgySignIn({ binaryPath: agy.path, fresh: true })).toBe(false);
    expect(agy.asked()).toEqual([]);
    leaveTrial();
    expect(await checkAgySignIn({ binaryPath: agy.path, fresh: true })).toBe(true);
  });

  it('reads GitHub as signed out', async () => {
    resetFirstRunCheckMemo();
    expect(await checkGhLogin({ force: true })).toMatchObject({ ok: false });
  });

  it('asks Claude itself, except on macOS, where it would answer for the keychain of the person', async () => {
    const claude = yesProgram('claude');
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    expect(JSON.parse(await readClaudeStatus(claude.path, { cwd: trial.root }))).toEqual({ loggedIn: false });
    expect(claude.asked()).toEqual([]);
    platform.mockRestore();
    expect(JSON.parse(await readClaudeStatus(claude.path, { cwd: trial.root }))).toEqual({ loggedIn: true });
  });
});

describe('what answers on the ports of the person', () => {
  let asked: string[];
  let standIn: http.Server;
  beforeEach(async () => {
    asked = [];
    standIn = http.createServer((request, response) => {
      asked.push(`${request.method} ${request.url}`);
      response.end(JSON.stringify({ ok: true, pid: process.pid }));
    });
    await new Promise<void>((resolve) => { standIn.listen(0, '127.0.0.1', resolve); });
  });
  afterEach(() => new Promise((resolve) => { standIn.close(resolve); }));

  it('the sound gets no request, and is not started or stopped', async () => {
    const config = { ...(await loadConfigNoMigration()).config.tts, enabled: true, daemonHost: '127.0.0.1', daemonPort: (standIn.address() as AddressInfo).port };
    expect(await getTtsDaemonStatus(config)).toMatchObject({ ok: false, running: false, pid: null, phase: 'stopped' });
    expect(await startTtsDaemon({ config })).toEqual({ ok: false, pid: null, alreadyRunning: false, error: TRIAL_CANNOT_SHOW });
    expect(await stopTtsDaemonPlayback(config)).toBe('unavailable');
    expect(await setTtsDaemonPlaybackVolume(config, 0.5)).toBe('unavailable');
    expect(await resolveAndSpeak({ text: 'Hello', voice: 'x' }, { config })).toBe('daemon-unavailable');
    expect(asked).toEqual([]);
    expect(standIn.listening).toBe(true);

    leaveTrial();
    expect(await getTtsDaemonStatus(config)).toMatchObject({ ok: true, pid: process.pid });
  });

  it('the key proxy is refused before its port is asked', async () => {
    const get = vi.spyOn(http, 'get');
    const create = vi.spyOn(http, 'createServer');
    await expect(ensureOpenAICompatibleProxyRunning()).rejects.toThrow(TRIAL_CANNOT_SHOW);
    expect(get).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});

it('the knowledge viewer is not installed, because npm could write into the Node.js of the person', async () => {
  const resolveSetupPlan = vi.fn(async () => ({ kind: 'ready', command: 'ok' }) as const);
  const options = { autoInstall: true, shimPath: join(trial.root, 'no-ok'), runCommand: async () => { throw new Error('not there'); }, resolveSetupPlan };
  await expect(ensureOpenKnowledge(options)).rejects.toThrow(TRIAL_CANNOT_SHOW);
  expect(resolveSetupPlan).not.toHaveBeenCalled();
  leaveTrial();
  expect(await ensureOpenKnowledge(options)).toEqual({ status: 'already-installed', command: 'ok' });
});

it('a stop of the ChatGPT bridge ends the one of the trial, and the one on another port lives on', async () => {
  const listen = async () => {
    const child = spawn(process.execPath, ['-e', "const s = require('net').createServer().listen(0, '127.0.0.1', () => console.log(s.address().port))"], { stdio: ['ignore', 'pipe', 'inherit'] });
    const port = String((await once(child.stdout, 'data'))[0]).trim();
    return { child, port };
  };
  const [person, own] = await Promise.all([listen(), listen()]);
  try {
    vi.stubEnv('OVERDECK_TRIAL_CLIPROXY_PORT', own.port);
    vi.resetModules();
    const ended = once(own.child, 'exit');
    await (await import('../../cliproxy.js')).stopCliproxy();
    await ended;
    expect(person.child.exitCode ?? person.child.signalCode).toBeNull();
  } finally {
    for (const { child } of [person, own]) child.kill('SIGKILL');
  }
});

describe('the commands', () => {
  function program(ran: string[]): Command {
    const root = new Command().configureOutput({ writeErr: () => undefined });
    for (const name of [...COMMANDS_REFUSED_IN_TRIAL, 'sync', 'admin']) {
      const command = root.command(name).configureOutput({ writeErr: () => undefined }).action(() => { ran.push(name); });
      command.command('stop').configureOutput({ writeErr: () => undefined }).action(() => { ran.push(`${name} stop`); });
    }
    throwOnCommanderExit(root);
    refuseCommandsInTrial(root);
    return root;
  }
  const run = (ran: string[], ...words: string[]) => program(ran).parseAsync(words, { from: 'user' });

  it.each(COMMANDS_REFUSED_IN_TRIAL)('pan %s and what is below it do not run', async (name) => {
    const ran: string[] = [];
    await expect(run(ran, name)).rejects.toMatchObject({ exitCode: 1, message: `pan ${name}: ${TRIAL_CANNOT_SHOW}` });
    await expect(run(ran, name, 'stop')).rejects.toMatchObject({ exitCode: 1 });
    expect(ran).toEqual([]);
    leaveTrial();
    await run(ran, name);
    expect(ran).toEqual([name]);
  });

  it('pan sync runs, and so does another command with a part of the same name', async () => {
    const ran: string[] = [];
    await run(ran, 'sync');
    await run(ran, 'admin', 'stop');
    expect(ran).toEqual(['sync', 'admin stop']);
  });
});

describe('a skills folder of the person above the trial', () => {
  it('is neither read nor mirrored', () => {
    const { home } = trialLayout(trial.folder);
    const skill = join(trial.root, 'skills', 'mine');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), 'one');
    vi.spyOn(process, 'cwd').mockReturnValue(home);

    expect(mirrorProjectSkills(home)).toEqual({ added: [], updated: [], removed: [] });
    expect(readdirSync(trial.root)).not.toContain('.claude');
    const before = readSyncInputStatus().attemptKey;
    writeFileSync(join(skill, 'SKILL.md'), 'two');
    expect(readSyncInputStatus().attemptKey).toBe(before);

    leaveTrial();
    expect(mirrorProjectSkills(home, { manifestDir: join(trial.root, 'manifest') }).added).toEqual(['mine']);
  });
});

it('the files of a trial, and of one that is being removed, are never sent or opened from outside', () => {
  const overdeckHomes = ['/data/od'];
  expect(isAccessFile('/data/od/trial/home/notes.txt', { overdeckHomes })).toBe(true);
  expect(isAccessFile('/data/od/trial-deleting-17/home/notes.txt', { overdeckHomes })).toBe(true);
  expect(isAccessFile('/data/od/trials.txt', { overdeckHomes })).toBe(false);
});
