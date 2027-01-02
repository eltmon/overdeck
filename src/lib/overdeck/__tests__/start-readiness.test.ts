import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OhmypiCodexAuthStatus } from '../../ohmypi-codex-auth.js';
import type { RuntimeName } from '../../runtimes/types.js';
import { checkClaudeLogin } from '../../first-run-checks.js';
import { SETUP_INSTALL_TARGETS, type SetupInstallJob, type SetupInstallStatus, type SetupInstallTarget } from '../../setup-installer.js';
import {
  checkStartReadiness,
  hostStartReadinessDeps,
  startFailedWait,
  startingWait,
  type StartReadiness,
  type StartReadinessDeps,
} from '../start-readiness.js';

const ompStatus = vi.hoisted(() => vi.fn());
vi.mock('../../ohmypi-codex-auth.js', () => ({ getOhmypiCodexAuthStatus: ompStatus }));
beforeEach(() => {
  ompStatus.mockReset().mockResolvedValue({ status: 'missing' });
  vi.stubEnv('OPENAI_API_KEY', '');
});
afterEach(() => { vi.unstubAllEnvs(); });

const NOW = Date.parse('2026-12-30T12:00:00.000Z');
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const HARNESSES: Record<RuntimeName, { id: string; label: string; installs: boolean; about?: string }> = {
  'claude-code': { id: 'claude', label: 'Claude Code', installs: true },
  codex: { id: 'codex', label: 'Codex', installs: true },
  pi: { id: 'pi', label: 'Pi', installs: true },
  opencode: { id: 'opencode', label: 'OpenCode', installs: true },
  ohmypi: { id: 'omp', label: 'Oh My Pi', installs: false },
  acp: { id: 'kimi', label: 'Kimi Code', installs: false },
  'kimi-code': { id: 'kimi', label: 'Kimi Code', installs: false },
  muse: { id: 'muse', label: 'Muse Code', installs: false },
  'prime-agent': { id: 'prime-agent', label: 'Prime Agent', installs: false },
  grok: { id: 'grok', label: 'Grok Build', installs: false },
  antigravity: { id: 'agy', label: 'Google Antigravity', installs: true, about: ". It is Google's program." },
};

const running = (msAgo = 0, bytes = 0): SetupInstallJob => ({
  state: 'running', trigger: 'boot', startedAt: at(msAgo), detail: null, missing: bytes ? { names: [], bytes } : null,
});
const waiting = (reason: 'offline' | 'low-data'): SetupInstallJob => ({
  state: 'waiting', trigger: 'boot', startedAt: at(0), reason, retryAt: at(-15_000), missing: null,
});
const failed: SetupInstallJob = { state: 'failed', trigger: 'boot', startedAt: at(9_000), finishedAt: at(1_000), message: 'raw npm text' };
const succeeded = (msAgo: number): SetupInstallJob => ({ state: 'succeeded', trigger: 'boot', startedAt: at(msAgo), finishedAt: at(msAgo) });

/** An installer that only remembers what was started. */
function fakeInstaller(jobs: Partial<Record<SetupInstallTarget, SetupInstallJob>> = {}, blocked = false) {
  const status = (target: SetupInstallTarget): SetupInstallStatus => ({
    block: blocked ? 'unsupported-platform' : null, job: jobs[target] ?? { state: 'idle' },
  });
  const start = vi.fn((target: SetupInstallTarget, _trigger: 'boot' | 'button') => {
    jobs[target] = running();
    return status(target);
  });
  const report = () => ({
    starting: false,
    targets: Object.fromEntries(SETUP_INSTALL_TARGETS.map((target) => [target, status(target)])) as Record<SetupInstallTarget, SetupInstallStatus>,
  });
  return { start, report };
}

function makeDeps(overrides: Partial<StartReadinessDeps> = {}): StartReadinessDeps {
  return {
    installer: fakeInstaller(),
    automaticInstallAllowed: () => true,
    isLowData: () => false,
    now: () => NOW,
    agentInstalled: async () => true,
    configuredPath: () => undefined,
    toolsInstalled: async () => true,
    backendAvailable: async () => true,
    providerGap: async () => null,
    signInGap: async () => null,
    ...overrides,
  };
}

const CLAUDE = { harness: 'claude-code', model: 'claude-opus-5-6', cwd: tmpdir() } as const;
const waitOf = (result: StartReadiness) => (result.ready ? null : result.wait);
const missingAgent = { agentInstalled: async () => false };
const missingTools = { toolsInstalled: async () => false };

describe('a missing coding agent', () => {
  it.each(Object.entries(HARNESSES) as [RuntimeName, (typeof HARNESSES)[RuntimeName]][])('%s: says it and offers the way to get it', async (harness, { id, label, installs, about = '' }) => {
    const installer = fakeInstaller();
    const wait = waitOf(await checkStartReadiness({ harness, model: null, cwd: tmpdir() }, makeDeps({ ...missingAgent, installer })));
    if (installs) {
      expect(wait).toEqual({ state: 'working', line: `Installing ${label}, about 2 minutes${about}`, action: null });
      expect(installer.start.mock.calls).toEqual([[id, 'boot']]);
    } else {
      expect(wait).toEqual({ state: 'needs-you', line: `${label} is not installed yet`, action: { kind: 'tool', id } });
      expect(installer.start).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['on a metered link', false, "Google Antigravity is not installed yet. It is Google's program, and Overdeck installs it for you."],
    ['on a machine without a build, where Overdeck installs nothing', true, 'Google Antigravity is not installed yet'],
  ])('says what Google Antigravity is %s (PAN-8321)', async (_case, blocked, line) => {
    const deps = makeDeps({ ...missingAgent, installer: fakeInstaller({}, blocked), isLowData: () => true });
    expect(waitOf(await checkStartReadiness({ harness: 'antigravity', model: null, cwd: tmpdir() }, deps)))
      .toEqual({ state: 'needs-you', line, action: { kind: 'tool', id: 'agy' } });
  });

  it.each(['kimi-code', 'acp'] as const)('%s: names the path in the configuration that does not work (PAN-8248)', async (harness) => {
    const deps = makeDeps({ ...missingAgent, configuredPath: (asked) => (asked === harness ? '/opt/kimi' : undefined) });
    expect(waitOf(await checkStartReadiness({ harness, model: null, cwd: tmpdir() }, deps))).toEqual({
      state: 'needs-you', line: 'The path to Kimi Code in your Overdeck configuration does not work', action: null,
    });
  });

  it('starts with a configured path that works (PAN-8248)', async () => {
    expect(await checkStartReadiness({ harness: 'kimi-code', model: null, cwd: tmpdir() }, makeDeps({ configuredPath: () => '/opt/kimi' }))).toEqual({ ready: true });
  });

  it('waits for the end of an install, because npm puts a placeholder in place of the program first (PAN-8132)', async () => {
    const deps = makeDeps({ installer: fakeInstaller({ claude: running() }) });
    expect(waitOf(await checkStartReadiness(CLAUDE, deps))).toEqual({ state: 'working', line: 'Installing Claude Code, about 2 minutes', action: null });
  });

  it.each([
    ['a metered link', { isLowData: () => true }],
    ['a home that installs nothing by itself', { automaticInstallAllowed: () => false }],
    ['a machine Overdeck has no build for', { installer: fakeInstaller({}, true) }],
  ])('offers the Install button on %s', async (_case, overrides) => {
    const installer = 'installer' in overrides ? overrides.installer : fakeInstaller();
    const wait = waitOf(await checkStartReadiness(CLAUDE, makeDeps({ ...missingAgent, installer, ...overrides })));
    expect(wait).toEqual({ state: 'needs-you', line: 'Claude Code is not installed yet', action: { kind: 'tool', id: 'claude' } });
    expect(installer.start).not.toHaveBeenCalled();
  });

  it.each([
    ['running for two minutes', running(2 * 60_000), { state: 'working', line: 'Still installing Claude Code', action: null }],
    ['waiting for a network', waiting('offline'), { state: 'working', line: 'Waiting for the internet to install Claude Code', action: null }],
    ['held by a metered link', waiting('low-data'), { state: 'needs-you', line: 'Claude Code is not installed yet', action: { kind: 'tool', id: 'claude' } }],
    ['failed', failed, { state: 'failed', line: 'Claude Code could not be installed', action: { kind: 'retry' } }],
    ['finished without a program', succeeded(60 * 60_000), { state: 'failed', line: 'Claude Code could not be installed', action: { kind: 'retry' } }],
  ])('names an install that is %s, and does not start it again', async (_case, job, expected) => {
    const installer = fakeInstaller({ claude: job });
    expect(waitOf(await checkStartReadiness(CLAUDE, makeDeps({ ...missingAgent, installer })))).toEqual(expected);
    expect(installer.start).not.toHaveBeenCalled();
  });

  it('starts a failed install again when the user tries again, also on a metered link', async () => {
    const installer = fakeInstaller({ claude: failed });
    const deps = makeDeps({ ...missingAgent, installer, isLowData: () => true });
    expect(waitOf(await checkStartReadiness(CLAUDE, deps, { retry: true }))?.state).toBe('working');
    expect(installer.start.mock.calls).toEqual([['claude', 'button']]);
  });
});

describe('Overdeck\'s own set-up', () => {
  it('installs everything at the same time and names the agent first', async () => {
    const installer = fakeInstaller();
    const signInGap = vi.fn(async () => ({ kind: 'sign-in' }) as const);
    const deps = makeDeps({ ...missingAgent, ...missingTools, backendAvailable: async () => false, signInGap, installer });
    expect(waitOf(await checkStartReadiness(CLAUDE, deps))?.line).toBe('Installing Claude Code, about 2 minutes');
    expect(installer.start.mock.calls).toEqual([['claude', 'boot'], ['tools', 'boot'], ['herdr', 'boot']]);
    expect(signInGap).not.toHaveBeenCalled();
  });

  it.each([
    ['running, sizes known', { tools: running(0, 40_000_000), herdr: running(0, 8_200_000) }, 'working', 'Setting up Overdeck, 48 MB to download', null],
    ['running, size not known', { tools: running(), herdr: running() }, 'working', 'Setting up Overdeck', null],
    ['one waiting for a network', { tools: waiting('offline'), herdr: running() }, 'working', 'Waiting for the internet to set up Overdeck', null],
    ['one failed', { tools: running(), herdr: failed }, 'failed', 'Overdeck could not finish its set-up', { kind: 'retry' }],
    ['one held', { tools: running(), herdr: waiting('low-data') }, 'needs-you', 'Overdeck is not set up yet', { kind: 'tool', id: 'herdr' }],
  ] as const)('%s', async (_case, jobs, state, line, action) => {
    const deps = makeDeps({ ...missingTools, backendAvailable: async () => false, installer: fakeInstaller({ ...jobs }) });
    expect(waitOf(await checkStartReadiness(CLAUDE, deps))).toEqual({ state, line, action });
  });

  it('repairs a set-up that worked once and is gone again', async () => {
    const installer = fakeInstaller({ herdr: succeeded(6 * 60_000) });
    await checkStartReadiness(CLAUDE, makeDeps({ backendAvailable: async () => false, installer }));
    expect(installer.start.mock.calls).toEqual([['herdr', 'boot']]);
  });

  it('remembers only complete tools', async () => {
    const toolsInstalled = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValue(true);
    const deps = makeDeps({ toolsInstalled });
    const results = [];
    for (let i = 0; i < 4; i++) results.push((await checkStartReadiness(CLAUDE, deps)).ready);
    expect(results).toEqual([false, true, true, true]);
    expect(toolsInstalled).toHaveBeenCalledTimes(2);
  });
});

describe('credentials', () => {
  it.each([
    ['claude-code', 'claude', 'Sign in to Claude'],
    ['codex', 'codex', 'Sign in to Codex'],
    ['pi', 'pi', 'Sign in to Pi'],
    ['grok', 'grok', 'Sign in to Grok Build'],
  ] as const)('%s signed out: offers the sign-in', async (harness, terminal, label) => {
    const wait = waitOf(await checkStartReadiness({ harness, model: null, cwd: tmpdir() }, makeDeps({ signInGap: async () => ({ kind: 'sign-in' }) })));
    expect(wait).toEqual({
      state: 'needs-you', line: 'Your message goes out as soon as you are signed in', action: { kind: 'sign-in', terminal, label },
    });
  });

  it('names the Google account when Google Antigravity is signed out (PAN-8321)', async () => {
    const deps = makeDeps({ signInGap: async () => ({ kind: 'sign-in' }) });
    expect(waitOf(await checkStartReadiness({ harness: 'antigravity', model: null, cwd: tmpdir() }, deps))).toEqual({
      state: 'needs-you',
      line: "Google Antigravity is Google's program. Your message goes out as soon as you are signed in with your Google account.",
      action: { kind: 'sign-in', terminal: 'agy', label: 'Sign in with Google' },
    });
  });

  it.each([
    ['openrouter', 'OpenRouter needs an API key', 'Settings → Providers → OpenRouter'],
    ['groq', 'Groq needs an API key', 'Settings → Providers'],
  ])('%s without a key: names the setting and asks for no sign-in', async (provider, line, path) => {
    const signInGap = vi.fn(async () => null);
    const wait = waitOf(await checkStartReadiness(CLAUDE, makeDeps({ providerGap: async () => ({ kind: 'key', provider }), signInGap })));
    expect(wait).toEqual({ state: 'needs-you', line, action: { kind: 'settings', path } });
    expect(signInGap).not.toHaveBeenCalled();
  });
});

describe('the ChatGPT sign-in of Oh My Pi (PAN-8248)', () => {
  const check = (model: string) => {
    const { signInGap } = hostStartReadinessDeps(fakeInstaller());
    return checkStartReadiness({ harness: 'ohmypi', model, cwd: tmpdir() }, makeDeps({ signInGap }));
  };

  it.each<OhmypiCodexAuthStatus>([
    { status: 'missing' },
    { status: 'expired', expiresAt: 0, refreshFailed: true },
  ])('holds an OpenAI model when it is $status, without a button', async (status) => {
    ompStatus.mockResolvedValue(status);
    expect(waitOf(await check('gpt-6.1-terra'))).toEqual({
      state: 'needs-you', line: 'Oh My Pi has no ChatGPT sign-in that works. Sign in with /login inside Oh My Pi, or use another coding agent for this model', action: null,
    });
    expect(ompStatus).toHaveBeenCalledExactlyOnceWith({ refreshIfExpired: true });
  });

  it.each<OhmypiCodexAuthStatus>([{ status: 'ok', expiresAt: NOW }, { status: 'unavailable' }])('starts when it is $status', async (status) => {
    ompStatus.mockResolvedValue(status);
    expect(await check('gpt-6.1-terra')).toEqual({ ready: true });
  });

  it('is not asked for a model of another provider', async () => {
    expect(await check('claude-opus-5-6')).toEqual({ ready: true });
    expect(ompStatus).not.toHaveBeenCalled();
  });
});

describe('an unclear answer starts the conversation', () => {
  const probes = ['agentInstalled', 'toolsInstalled', 'backendAvailable', 'providerGap', 'signInGap'] as const;

  it.each(probes)('%s fails', async (probe) => {
    const deps = makeDeps({ [probe]: async () => { throw new Error('unreadable'); } });
    expect(await checkStartReadiness(CLAUDE, deps)).toEqual({ ready: true });
  });

  it.each(probes)('%s hangs', async (probe) => {
    vi.useFakeTimers();
    try {
      const result = checkStartReadiness(CLAUDE, makeDeps({ [probe]: () => new Promise(() => {}) }));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await result).toEqual({ ready: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a coding agent that is there but does not start (PAN-8238)', () => {
  let home: string;
  const real = { HOME: process.env.HOME, PATH: process.env.PATH };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'start-ready-'));
    mkdirSync(join(home, 'bin'));
    process.env.HOME = home;
    process.env.PATH = `${join(home, 'bin')}:/usr/bin:/bin`;
  });
  afterEach(() => {
    process.env.HOME = real.HOME;
    process.env.PATH = real.PATH;
    rmSync(home, { recursive: true, force: true });
  });

  const program = (name: string, script: string) => writeFileSync(join(home, 'bin', name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const check = (harness: RuntimeName, installer = fakeInstaller()) =>
    checkStartReadiness({ harness, model: null, cwd: home }, makeDeps({ installer, agentInstalled: hostStartReadinessDeps(installer).agentInstalled }));

  it('is installed again, and the conversation starts once it answers', async () => {
    program('claude', 'exit 1');
    const installer = fakeInstaller();
    expect(waitOf(await check('claude-code', installer))?.line).toBe('Installing Claude Code, about 2 minutes');
    expect(installer.start.mock.calls).toEqual([['claude', 'boot']]);

    program('claude', 'echo 2.1.358');
    expect(await check('claude-code')).toEqual({ ready: true });
  });

  it('holds nothing when Overdeck could not install it', async () => {
    program('grok', 'exit 1');
    expect(await check('grok')).toEqual({ ready: true });
  });
});

describe('the sign-in of Claude Code', () => {
  let home: string;
  const real = { HOME: process.env.HOME, PATH: process.env.PATH };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'start-ready-'));
    mkdirSync(join(home, 'bin'));
    process.env.HOME = home;
    process.env.PATH = `${join(home, 'bin')}:/usr/bin:/bin`;
  });
  afterEach(() => {
    process.env.HOME = real.HOME;
    process.env.PATH = real.PATH;
    rmSync(home, { recursive: true, force: true });
  });

  const claudeThat = (script: string) => {
    const path = join(home, 'bin', 'claude');
    writeFileSync(path, `#!/bin/sh\n[ "$1 $2" = "auth status" ] || exit 9\n${script}\n`);
    chmodSync(path, 0o755);
  };
  const check = () => checkStartReadiness(CLAUDE, { ...makeDeps(), signInGap: hostStartReadinessDeps(fakeInstaller()).signInGap });

  it('holds on a clear signed-out answer, which comes with exit code 1', async () => {
    claudeThat(`echo '{"loggedIn": false, "authMethod": "none"}'; exit 1`);
    expect(waitOf(await check())?.action).toEqual({ kind: 'sign-in', terminal: 'claude', label: 'Sign in to Claude' });
  });

  it('ends an older answer of the checks that Home shows (PAN-8316)', async () => {
    claudeThat(`echo '{"loggedIn": false}'; exit 1`);
    expect((await checkClaudeLogin({ force: true })).ok).toBe(false);
    expect(waitOf(await check())?.action?.kind).toBe('sign-in');
    claudeThat(`echo '{"loggedIn": true}'`);
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude/.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'none' } }));
    expect((await checkClaudeLogin()).ok).toBe(false);
    expect(await check()).toEqual({ ready: true });
    expect((await checkClaudeLogin()).ok).toBe(true);
  });

  it.each([
    ['signed in', `echo '{"loggedIn": true}'`],
    ['an old version without the command', `echo 'unknown command'; exit 1`],
    ['no answer', 'exit 1'],
    ['an answer without the field', `echo '{}'`],
    ['stopped by the time limit', 'kill -TERM $$'],
  ])('starts with %s', async (_case, script) => {
    claudeThat(script);
    expect(await check()).toEqual({ ready: true });
  });

  describe('that runs an OpenAI model', () => {
    const checkGpt = (harness: RuntimeName, overrides: Partial<StartReadinessDeps> = {}) => {
      const { providerGap, signInGap } = hostStartReadinessDeps(fakeInstaller());
      return checkStartReadiness({ harness, model: 'gpt-6.1-terra', cwd: tmpdir() }, makeDeps({ providerGap, signInGap, ...overrides }));
    };

    it.each(['claude-code', 'ohmypi', 'codex'] as const)('asks for the sign-in of Codex under %s', async (harness) => {
      claudeThat(`echo '{"loggedIn": true}'`);
      expect(waitOf(await checkGpt(harness))).toEqual({
        state: 'needs-you',
        line: 'Your message goes out as soon as you are signed in',
        action: { kind: 'sign-in', terminal: 'codex', label: 'Sign in to Codex' },
      });
    });

    it.each(['codex', 'pi', 'ohmypi'] as const)('starts %s with an OpenAI API key and no sign-in (PAN-8474)', async (harness) => {
      vi.stubEnv('OPENAI_API_KEY', ['sk', 'ready'].join('-'));
      expect(await checkGpt(harness)).toEqual({ ready: true });
    });

    it('holds Oh My Pi although there is a key, when Codex is signed in and its own login has expired (PAN-8474)', async () => {
      vi.stubEnv('OPENAI_API_KEY', ['sk', 'ready'].join('-'));
      mkdirSync(join(home, '.codex'));
      writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'a', refresh_token: 'r' } }));
      ompStatus.mockResolvedValue({ status: 'expired', expiresAt: 0, refreshFailed: true });
      expect(waitOf(await checkGpt('ohmypi'))?.line).toContain('Sign in with /login inside Oh My Pi');
    });

    it('still asks for the sign-in under Claude Code when there is only a key', async () => {
      vi.stubEnv('OPENAI_API_KEY', ['sk', 'ready'].join('-'));
      expect(waitOf(await checkGpt('claude-code'))).toEqual({
        state: 'needs-you',
        line: 'Claude Code needs a ChatGPT sign-in for this model. Your OpenAI API key works with Codex, Pi, Oh My Pi and Prime Agent',
        action: { kind: 'sign-in', terminal: 'codex', label: 'Sign in to Codex' },
      });
    });

    it('installs Codex first, because the sign-in is its command', async () => {
      claudeThat(`echo '{"loggedIn": true}'`);
      const installer = fakeInstaller();
      expect(waitOf(await checkGpt('claude-code', { installer, agentInstalled: async (harness) => harness !== 'codex' }))).toEqual({ state: 'working', line: 'Installing Codex, about 2 minutes', action: null });
      expect(installer.start.mock.calls).toEqual([['codex', 'boot']]);
    });

    it('starts once somebody is signed in', async () => {
      claudeThat(`echo '{"loggedIn": true}'`);
      mkdirSync(join(home, '.codex'));
      writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'a', refresh_token: 'r' } }));
      expect(await checkGpt('claude-code')).toEqual({ ready: true });
    });
  });
});

it('never shows a command or the name of a tool the user did not choose', async () => {
  const lines = [startingWait('claude-code').line, startFailedWait(null, null).line];
  const collect = async (overrides: Partial<StartReadinessDeps>, harness: RuntimeName = 'claude-code') => {
    const wait = waitOf(await checkStartReadiness({ harness, model: 'm' }, makeDeps(overrides)));
    expect(wait).not.toBeNull();
    lines.push(wait!.line, ...(wait!.action?.kind === 'sign-in' ? [wait!.action.label] : []));
  };
  const jobs = [undefined, running(0, 5_000_000), running(180_000), waiting('offline'), waiting('low-data'), failed];
  for (const job of jobs) {
    await collect({ ...missingTools, backendAvailable: async () => false, installer: fakeInstaller(job ? { tools: job, herdr: job } : {}, !job) });
    for (const harness of Object.keys(HARNESSES) as RuntimeName[]) {
      const { id } = HARNESSES[harness];
      await collect({ ...missingAgent, installer: fakeInstaller(job ? { [id]: job } : {}) }, harness);
    }
  }
  for (const harness of Object.keys(HARNESSES) as RuntimeName[]) await collect({ signInGap: async () => ({ kind: 'sign-in' }) }, harness);
  await collect({ providerGap: async () => ({ kind: 'key', provider: 'openrouter' }) });
  for (const harness of ['kimi-code', 'acp'] as const) await collect({ ...missingAgent, configuredPath: () => '/opt/kimi' }, harness);
  await collect({ signInGap: async () => ({ kind: 'unavailable-sign-in' }) }, 'ohmypi');
  expect(startingWait('claude-code')).toEqual({ state: 'starting', line: 'Starting Claude Code', action: null });
  expect(startFailedWait('codex', null)).toEqual({ state: 'failed', line: 'Codex did not start', action: { kind: 'retry' } });
  for (const line of lines) {
    expect(line).not.toMatch(/herdr|tmux|\bjq\b|node\.?js|hook|npm|curl|sudo|`|\bpan \w/i);
    expect(line).not.toContain('raw npm text');
  }
});
