/**
 * PAN-5754 WI-24: `pan doctor` agent isolation rows, with injected platform, PATH, Overdeck's
 * socat, config and configured harnesses.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { homeOutsideTmp, installManagedSocat, removeDir, socatDeps, trustedBinDir } from '../../../lib/agent-isolation/__tests__/sandbox-fixtures.js';
import { checkAgentIsolation, configuredHarnesses } from '../doctor-agent-isolation.js';

let bin: string;
/** The Overdeck home, outside /tmp (which every isolated agent can write). */
let home: string;
const originalHome = process.env.OVERDECK_HOME;
beforeEach(() => {
  bin = trustedBinDir(['bwrap', 'socat']);
  home = homeOutsideTmp();
  process.env.OVERDECK_HOME = home;
});
afterEach(() => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  removeDir(bin);
  removeDir(home);
});
/** bwrap on PATH and Overdeck's verified socat. */
const present = () => {
  installManagedSocat(home);
  return { searchPath: bin, socat: socatDeps(home) };
};
/** The registered projects are this host's; each case states the push credentials it reads. */
const noPushCredentials = async () => [];
const noProjects = async () => [];
const paths = { home: '/home/op', overdeckHome: '/home/op/.overdeck' };

describe('pan doctor agent isolation (PAN-5754 FR-13)', () => {
  it('reports isolation on and the Claude Code sandbox ready on Linux', async () => {
    const checks = await checkAgentIsolation({ pushCredentials: noPushCredentials, projects: noProjects, config: {}, platform: 'linux', ...present(), harnesses: ['claude-code'] });
    expect(checks).toEqual([
      { name: 'Agent isolation', status: 'ok', message: 'on' },
      { name: 'Claude Code sandbox', status: 'ok', message: `bwrap (${join(bin, 'bwrap')}) and Overdeck's verified socat found` },
    ]);
  });

  it('lists the allow_write entries it ignores', async () => {
    const checks = await checkAgentIsolation({ pushCredentials: noPushCredentials, projects: noProjects,
      config: { agents: { isolation: { allow_write: ['rel/dir', home, '/srv/data'] } } }, platform: 'darwin', harnesses: [] });
    const row = checks.find((check) => check.name === 'Agent isolation: allow_write');
    expect(row?.status).toBe('warn');
    expect(row?.message).toBe(`ignoring relative path 'rel/dir' (use an absolute or ~/ path); ignoring '${home}': it would let isolated agents change Overdeck's own files in ${home}`);
  });

  it('judges the sandbox binaries against the roots every isolated agent can write', async () => {
    installManagedSocat(home);
    const checks = await checkAgentIsolation({ pushCredentials: noPushCredentials, projects: noProjects,
      config: { agents: { isolation: { allow_write: [bin] } } }, platform: 'linux', ...present(), harnesses: ['claude-code'] });
    const sandbox = checks.find((check) => check.name === 'Claude Code sandbox');
    expect(sandbox?.status).toBe('error');
    expect(sandbox?.message).toBe(`missing bwrap (bwrap at ${join(bin, 'bwrap')}: ${join(bin, 'bwrap')} is in a directory an isolated agent can write): every isolated Claude Code agent is refused at launch`);
  });

  it('errors naming socat when it is missing on Linux, points at pan install, and installs nothing', async () => {
    const bwrapOnly = trustedBinDir(['bwrap']);
    try {
      const checks = await checkAgentIsolation({ pushCredentials: noPushCredentials, projects: noProjects,
        config: {},
        platform: 'linux',
        searchPath: bwrapOnly,
        socat: socatDeps(home, new TextEncoder().encode('never fetched')),
        harnesses: ['claude-code'],
      });
      const sandbox = checks.find((check) => check.name === 'Claude Code sandbox');
      expect(sandbox?.status).toBe('error');
      expect(sandbox?.message).toBe('missing socat: every isolated Claude Code agent is refused at launch');
      expect(sandbox?.fix).toBe('Run pan install to set it up, or set agents.isolation.enabled: false in ~/.overdeck/config.yaml to run agents unisolated');
    } finally {
      removeDir(bwrapOnly);
    }
  });

  it('warns once per configured harness that cannot fully isolate', async () => {
    const checks = await checkAgentIsolation({ pushCredentials: noPushCredentials, projects: noProjects, config: {}, platform: 'linux', ...present(), harnesses: ['claude-code', 'codex', 'pi', 'muse', 'grok'] });
    const rows = checks.filter((check) => check.name.startsWith('Agent isolation: '));
    expect(rows.map((row) => row.name)).toEqual(['Agent isolation: codex', 'Agent isolation: pi', 'Agent isolation: muse', 'Agent isolation: grok']);
    expect(rows.every((row) => row.status === 'warn')).toBe(true);
    expect(rows.find((row) => row.name.endsWith('pi'))?.message).toBe('pi: no sandbox — the agent token is used, but the agent can read operator secrets');
  });

  it('warns that the peer rule is off off Linux, and about Docker access', async () => {
    const checks = await checkAgentIsolation({ pushCredentials: noPushCredentials, projects: noProjects, config: { agents: { isolation: { allow_docker: true } } }, platform: 'darwin', harnesses: ['claude-code'] });
    expect(checks.map((check) => [check.name, check.status])).toEqual([
      ['Agent isolation', 'ok'],
      ['Dashboard peer rule', 'warn'],
      ['Docker access', 'warn'],
    ]);
  });

  it.each(['linux', 'darwin', 'win32'] as const)('says when no Node can run the write guard, because every launch is refused then: %s', async (platform) => {
    const deps = { pushCredentials: noPushCredentials, projects: noProjects, config: {}, platform, ...present() };
    const row = async (hookNodes?: string[]) => (await checkAgentIsolation({ ...deps, harnesses: ['claude-code'], ...(hookNodes ? { hookNodes } : {}) }))
      .find((check) => check.name === 'Write guard of isolated agents');
    expect(await row()).toBeUndefined();
    expect(await row([])).toMatchObject({ status: 'error', message: 'no usable Node.js (Node.js was not found): every isolated Claude Code agent is refused at launch' });
  });

  it('warns and reports nothing else when isolation is switched off', async () => {
    const checks = await checkAgentIsolation({ pushCredentials: noPushCredentials, projects: noProjects, config: { agents: { isolation: { enabled: false } } }, platform: 'linux', searchPath: '' });
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ name: 'Agent isolation', status: 'warn' });
    expect(checks[0]!.message).toContain('agents.isolation.enabled: false');
  });

  it('collects claude-code and every configured harness', () => {
    expect(configuredHarnesses({
      roles: { work: { model: 'x', harness: 'codex' }, review: { model: 'y', sub: { security: { harness: 'pi' } } } },
      models: { providers: { kimi: { enabled: true, harness: 'kimi-code' } } },
    } as never).sort()).toEqual(['claude-code', 'codex', 'kimi-code', 'pi']);
  });

  it('warns for each project whose only push credential the sandbox denies (PAN-5754)', async () => {
    const checks = await checkAgentIsolation({
      config: {},
      platform: 'linux',
      ...present(),
      harnesses: ['claude-code'],
      pushCredentialPaths: paths,
      pushCredentials: async () => [
        { project: 'blocked', remoteUrl: 'https://github.com/o/r.git', helpers: ['/usr/share/doc/git/contrib/credential/libsecret/git-credential-libsecret', 'store --file=/home/op/.overdeck/credentials/o-r'] },
        { project: 'ssh', remoteUrl: 'git@github.com:o/s.git', helpers: [] },
        { project: 'fine', remoteUrl: 'https://github.com/o/f.git', helpers: ['libsecret', '!/usr/bin/gh auth git-credential'] },
      ],
    });
    const rows = checks.filter((check) => check.name.startsWith('Agent push credential'));
    // PAN-6131: an ssh origin is pushed on the host by `pan task push`, so it is not a warning.
    expect(rows.map((row) => row.name)).toEqual(['Agent push credential: blocked']);
    expect(rows.every((row) => row.status === 'warn' && row.fix?.includes('gh auth setup-git'))).toBe(true);
  });

  it('errors for each project whose git dir holds a commondir that is not the placeholder, found without git (PAN-5754)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pan-5754-doctor-commondir-'));
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
    try {
      const repo = (name: string) => {
        const path = join(dir, name);
        git(dir, 'init', '-q', '-b', 'main', path);
        git(path, '-c', 'user.email=a@b', '-c', 'user.name=n', 'commit', '-q', '--allow-empty', '-m', 'init');
        return path;
      };
      const elsewhere = repo('elsewhere');
      // A project registered at a linked worktree is judged by its repository's main git dir.
      git(elsewhere, 'worktree', 'add', '-q', join(dir, 'elsewhere-wt'), '-b', 'feat');
      mkdirSync(join(dir, 'other.git'));
      writeFileSync(join(elsewhere, '.git', 'commondir'), join(dir, 'other.git'));
      const symlinked = repo('symlinked');
      writeFileSync(join(dir, 'dot'), '.');
      symlinkSync(join(dir, 'dot'), join(symlinked, '.git', 'commondir'));
      const missing = repo('missing');
      writeFileSync(join(missing, '.git', 'commondir'), join(dir, 'no-such-dir'));
      const directory = repo('directory');
      mkdirSync(join(directory, '.git', 'commondir'));
      const placeholder = repo('placeholder');
      writeFileSync(join(placeholder, '.git', 'commondir'), '.\n');
      const plain = repo('plain');

      const checks = await checkAgentIsolation({
        config: {},
        platform: 'darwin',
        harnesses: ['claude-code'],
        pushCredentials: noPushCredentials,
        projects: async () => [
          { project: 'elsewhere', path: elsewhere }, { project: 'symlinked', path: symlinked }, { project: 'missing', path: missing },
          { project: 'directory', path: directory }, { project: 'placeholder', path: placeholder }, { project: 'plain', path: plain },
          { project: 'via-worktree', path: join(dir, 'elsewhere-wt') },
        ],
      });
      const rows = checks.filter((check) => check.name.startsWith('Shared git dir'));
      expect(rows.map((row) => row.name).sort()).toEqual(
        ['directory', 'elsewhere', 'missing', 'symlinked', 'via-worktree'].map((project) => `Shared git dir: ${project}`),
      );
      expect(rows.every((row) => row.status === 'error' && row.message.includes('refused at launch') && row.fix?.includes('trailing newline'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
