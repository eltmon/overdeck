/**
 * PAN-5754 WI-24: `pan doctor` agent isolation rows, with injected platform, PATH lookup,
 * config and configured harnesses.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { checkAgentIsolation, configuredHarnesses } from '../doctor-agent-isolation.js';

const present = async (binary: string) => `/usr/bin/${binary}`;
/** The registered projects are this host's; each case states the push credentials it reads. */
const noPushCredentials = async () => [];
const noSharedGitDirs = async () => [];
const paths = { home: '/home/op', overdeckHome: '/home/op/.overdeck' };

describe('pan doctor agent isolation (PAN-5754 FR-13)', () => {
  it('reports isolation on and the Claude Code sandbox ready on Linux', async () => {
    const checks = await checkAgentIsolation({ pushCredentials: noPushCredentials, sharedGitDirs: noSharedGitDirs, config: {}, platform: 'linux', which: present, harnesses: ['claude-code'] });
    expect(checks).toEqual([
      { name: 'Agent isolation', status: 'ok', message: 'on' },
      { name: 'Claude Code sandbox', status: 'ok', message: 'bwrap and socat found' },
    ]);
  });

  it('errors naming socat when it is missing on Linux', async () => {
    const checks = await checkAgentIsolation({ pushCredentials: noPushCredentials, sharedGitDirs: noSharedGitDirs,
      config: {},
      platform: 'linux',
      which: async (binary) => (binary === 'socat' ? null : '/usr/bin/bwrap'),
      osRelease: async () => 'ID=fedora\n',
      harnesses: ['claude-code'],
    });
    const sandbox = checks.find((check) => check.name === 'Claude Code sandbox');
    expect(sandbox?.status).toBe('error');
    expect(sandbox?.message).toContain('socat');
    expect(sandbox?.fix).toBe('sudo dnf install socat, or set agents.isolation.enabled: false in ~/.overdeck/config.yaml to run agents unisolated');
  });

  it('warns once per configured harness that cannot fully isolate', async () => {
    const checks = await checkAgentIsolation({ pushCredentials: noPushCredentials, sharedGitDirs: noSharedGitDirs, config: {}, platform: 'linux', which: present, harnesses: ['claude-code', 'codex', 'pi', 'muse', 'grok'] });
    const rows = checks.filter((check) => check.name.startsWith('Agent isolation: '));
    expect(rows.map((row) => row.name)).toEqual(['Agent isolation: codex', 'Agent isolation: pi', 'Agent isolation: muse', 'Agent isolation: grok']);
    expect(rows.every((row) => row.status === 'warn')).toBe(true);
    expect(rows.find((row) => row.name.endsWith('pi'))?.message).toBe('pi: no sandbox — the agent token is used, but the agent can read operator secrets');
  });

  it('warns that the peer rule is off off Linux, and about Docker access', async () => {
    const checks = await checkAgentIsolation({ pushCredentials: noPushCredentials, sharedGitDirs: noSharedGitDirs, config: { agents: { isolation: { allow_docker: true } } }, platform: 'darwin', harnesses: ['claude-code'] });
    expect(checks.map((check) => [check.name, check.status])).toEqual([
      ['Agent isolation', 'ok'],
      ['Dashboard peer rule', 'warn'],
      ['Docker access', 'warn'],
    ]);
  });

  it('warns and reports nothing else when isolation is switched off', async () => {
    const checks = await checkAgentIsolation({ pushCredentials: noPushCredentials, sharedGitDirs: noSharedGitDirs, config: { agents: { isolation: { enabled: false } } }, platform: 'linux', which: async () => null });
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
      which: present,
      harnesses: ['claude-code'],
      pushCredentialPaths: paths,
      pushCredentials: async () => [
        { project: 'blocked', remoteUrl: 'https://github.com/o/r.git', helpers: ['/usr/share/doc/git/contrib/credential/libsecret/git-credential-libsecret', 'store --file=/home/op/.overdeck/credentials/o-r'] },
        { project: 'ssh', remoteUrl: 'git@github.com:o/s.git', helpers: [] },
        { project: 'fine', remoteUrl: 'https://github.com/o/f.git', helpers: ['libsecret', '!/usr/bin/gh auth git-credential'] },
      ],
    });
    const rows = checks.filter((check) => check.name.startsWith('Agent push credential'));
    expect(rows.map((row) => row.name)).toEqual(['Agent push credential: blocked', 'Agent push credential: ssh']);
    expect(rows.every((row) => row.status === 'warn' && row.fix?.includes('gh auth setup-git'))).toBe(true);
    expect(rows[1]!.message).toContain('ssh');
  });

  it('errors for a project whose shared git dir holds a commondir that is not the placeholder (PAN-5754)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pan-5754-doctor-commondir-'));
    try {
      const planted = join(dir, 'planted.git');
      const placeholder = join(dir, 'placeholder.git');
      const absent = join(dir, 'absent.git');
      for (const gitDir of [planted, placeholder, absent]) mkdirSync(gitDir);
      writeFileSync(join(planted, 'commondir'), '/elsewhere');
      writeFileSync(join(placeholder, 'commondir'), '.');
      const checks = await checkAgentIsolation({
        config: {},
        platform: 'darwin',
        harnesses: ['claude-code'],
        pushCredentials: noPushCredentials,
        sharedGitDirs: async () => [{ project: 'planted', commonDir: planted }, { project: 'ok', commonDir: placeholder }, { project: 'none', commonDir: absent }],
      });
      const rows = checks.filter((check) => check.name.startsWith('Shared git dir'));
      expect(rows.map((row) => [row.name, row.status])).toEqual([['Shared git dir: planted', 'error']]);
      expect(rows[0]!.message).toContain('refused at launch');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
