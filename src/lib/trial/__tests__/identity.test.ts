import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveExecutable } from '../../executable-search.js';
import { HARNESS_BINARIES, listHarnessInstalls } from '../../harness-binary.js';
import { planManagedTools } from '../../managed-tools/install.js';
import { MANAGED_TOOLS } from '../../managed-tools/pins.js';
import { automaticInstallAllowed, SETUP_INSTALL_TARGETS } from '../../setup-installer.js';
import { probeHerdrAvailability } from '../../terminal-backends/select.js';
import { isTrialProcess, PROGRAMS_HIDDEN_FROM_TRIAL, trialFolder, trialLayout } from '../identity.js';
import { makeTrial, TRIAL_CLIPROXY_PORT } from './trial-fixture.js';

let trial: ReturnType<typeof makeTrial>;
beforeEach(() => { trial = makeTrial(); });
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  rmSync(trial.root, { recursive: true, force: true });
});

const enterTrial = () => { for (const [name, value] of Object.entries(trial.env)) vi.stubEnv(name, value); };

function program(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '#!/bin/sh\necho 99.0.0\n');
  chmodSync(path, 0o755);
  return path;
}

describe('isTrialProcess', () => {
  it('is true with the environment that a trial gets', () => {
    expect(trialFolder(trial.env)).toBe(trial.folder);
    expect(isTrialProcess(trial.env)).toBe(true);
  });

  it('is false without a mark, and with another data folder or home folder', () => {
    expect(isTrialProcess({ ...trial.env, OVERDECK_HOME: join(trial.root, '.overdeck') })).toBe(false);
    expect(isTrialProcess({ ...trial.env, HOME: trial.root, USERPROFILE: trial.root })).toBe(false);
    expect(isTrialProcess({ ...trial.env, OVERDECK_TRIAL: '' })).toBe(false);
    rmSync(trialLayout(trial.folder).mark);
    expect(isTrialProcess(trial.env)).toBe(false);
  });
});

describe('the programs of a trial', () => {
  it('names every program that Overdeck installs or that can hold a conversation', () => {
    const installed = new Set<string>([...Object.keys(MANAGED_TOOLS), ...SETUP_INSTALL_TARGETS, ...HARNESS_BINARIES]);
    installed.delete('tools'); // the job of Node.js, Git and tmux
    installed.delete('ollama-model'); // what Ollama downloads
    expect([...PROGRAMS_HIDDEN_FROM_TRIAL].sort()).toEqual([...installed].sort());
  });

  it('finds none of them outside its folder, and the others as always', async () => {
    const bin = join(trial.root, 'person', 'bin');
    for (const name of [...PROGRAMS_HIDDEN_FROM_TRIAL, 'ps']) program(join(bin, name));
    const search = { pathValue: bin, allowLoginShell: false, runCommand: async () => join(trial.root, 'person') };
    expect(await resolveExecutable('claude', search)).toBe(join(bin, 'claude'));

    enterTrial();
    for (const name of PROGRAMS_HIDDEN_FROM_TRIAL) expect(await resolveExecutable(name, search), name).toBeNull();
    expect(await resolveExecutable('ps', search)).toBe(join(bin, 'ps'));
    expect(await listHarnessInstalls('claude-code', search)).toEqual([]);
    expect((await probeHerdrAvailability({ pathEnv: bin })).binary).toBeNull();
    const findOwn = async (tool: string) => join(bin, tool);
    expect((await planManagedTools(['node', 'git'], { findOwn, platform: 'linux', arch: 'x64' })).missing).toEqual(['node', 'git']);
  });

  it('does not take the login shell’s answer either', async () => {
    const claude = program(join(trial.root, 'person', 'claude'));
    enterTrial();
    const runCommand = async (command: string) => (command === '/bin/zsh' ? claude : '');
    expect(await resolveExecutable('claude', { pathValue: '', shell: '/bin/zsh', runCommand })).toBeNull();
  });

  it('finds its own, also when it looks for a newer one', async () => {
    const foreign = join(trial.root, 'person', 'bin');
    program(join(foreign, 'claude'));
    program(join(foreign, 'herdr'));
    const { home } = trialLayout(trial.folder);
    const own = program(join(home, '.local', 'bin', 'claude'));
    const herdr = program(join(home, '.local', 'bin', 'herdr'));
    enterTrial();
    const search = { pathValue: foreign, home, allowLoginShell: false, runCommand: async () => '' };
    expect(await resolveExecutable('claude', search)).toBe(own);
    expect(await listHarnessInstalls('claude-code', search)).toEqual([own]);
    expect((await probeHerdrAvailability({ pathEnv: foreign, homeDir: home })).binary).toBe(herdr);
  });

  it('may install them, but not as root, in CI or in a test', () => {
    const input = { session: 'overdeck-1a2b3c4d', uid: 501, env: trial.env };
    expect(automaticInstallAllowed(input)).toBe(true);
    expect(automaticInstallAllowed({ ...input, uid: 0 })).toBe(false);
    expect(automaticInstallAllowed({ ...input, env: { ...trial.env, CI: '1' } })).toBe(false);
    expect(automaticInstallAllowed({ ...input, env: { ...trial.env, VITEST: 'true' } })).toBe(false);
  });
});

describe('what a trial does not share with the person’s Overdeck', () => {
  it('has a CLIProxy port of its own, and CLIProxy comes with the first model', async () => {
    enterTrial();
    vi.resetModules();
    const { CLIPROXY_BASE_URL, CLIPROXY_PORT, cliproxyWaitsForModel, ensureCliproxyForModel } = await import('../../cliproxy.js');
    expect(CLIPROXY_PORT).toBe(TRIAL_CLIPROXY_PORT);
    expect(CLIPROXY_BASE_URL).toBe(`http://127.0.0.1:${TRIAL_CLIPROXY_PORT}`);
    expect(cliproxyWaitsForModel()).toBe(true);
    const start = vi.fn(async () => {});
    await ensureCliproxyForModel({ running: async () => false, start, answers: async () => true });
    expect(start).toHaveBeenCalledOnce();
  });

  it('never uses the port of the person, also without a number', async () => {
    const { cliproxyPort } = await import('../../cliproxy-endpoint.js');
    expect(cliproxyPort({})).toBe(8317);
    expect(cliproxyPort({ OVERDECK_TRIAL: trial.folder })).toBe(0);
  });

  it('has session cookies with other names', async () => {
    enterTrial();
    vi.resetModules();
    const auth = await import('../../../dashboard/server/routes/dashboard-auth.js');
    expect(auth.dashboardSessionCookieHeader()).toMatch(/^overdeck_session_trial=/);
    expect(auth.dashboardDeviceCookieHeader('odk_1')).toMatch(/^overdeck_device_trial=/);
  });
});
