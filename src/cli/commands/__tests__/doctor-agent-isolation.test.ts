/**
 * PAN-5754 WI-24: `pan doctor` agent isolation rows, with injected platform, PATH lookup,
 * config and configured harnesses.
 */
import { describe, expect, it } from 'vitest';

import { checkAgentIsolation, configuredHarnesses } from '../doctor-agent-isolation.js';

const present = async (binary: string) => `/usr/bin/${binary}`;

describe('pan doctor agent isolation (PAN-5754 FR-13)', () => {
  it('reports isolation on and the Claude Code sandbox ready on Linux', async () => {
    const checks = await checkAgentIsolation({ config: {}, platform: 'linux', which: present, harnesses: ['claude-code'] });
    expect(checks).toEqual([
      { name: 'Agent isolation', status: 'ok', message: 'on' },
      { name: 'Claude Code sandbox', status: 'ok', message: 'bwrap and socat found' },
    ]);
  });

  it('errors naming socat when it is missing on Linux', async () => {
    const checks = await checkAgentIsolation({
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
    const checks = await checkAgentIsolation({ config: {}, platform: 'linux', which: present, harnesses: ['claude-code', 'codex', 'pi', 'muse', 'grok'] });
    const rows = checks.filter((check) => check.name.startsWith('Agent isolation: '));
    expect(rows.map((row) => row.name)).toEqual(['Agent isolation: codex', 'Agent isolation: pi', 'Agent isolation: muse', 'Agent isolation: grok']);
    expect(rows.every((row) => row.status === 'warn')).toBe(true);
    expect(rows.find((row) => row.name.endsWith('pi'))?.message).toBe('pi: no sandbox — the agent token is used, but the agent can read operator secrets');
  });

  it('warns that the peer rule is off off Linux, and about Docker access', async () => {
    const checks = await checkAgentIsolation({ config: { agents: { isolation: { allow_docker: true } } }, platform: 'darwin', harnesses: ['claude-code'] });
    expect(checks.map((check) => [check.name, check.status])).toEqual([
      ['Agent isolation', 'ok'],
      ['Dashboard peer rule', 'warn'],
      ['Docker access', 'warn'],
    ]);
  });

  it('warns and reports nothing else when isolation is switched off', async () => {
    const checks = await checkAgentIsolation({ config: { agents: { isolation: { enabled: false } } }, platform: 'linux', which: async () => null });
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
});
