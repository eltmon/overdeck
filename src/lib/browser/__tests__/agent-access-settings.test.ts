import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ManagedPolicyResult } from '../../policy/managed-policy.js';
import {
  AgentAccessConfigSyntaxError,
  AgentAccessPolicyLockedError,
  AgentAccessSettingsValidationError,
  readAgentAccessSettings,
  saveAgentAccessSettings,
} from '../agent-access-settings.js';

// PAN-6042 WI-3: the browser.agent_access settings door behind GET/PUT /api/browser/agent-access.

const noPolicy = async (): Promise<ManagedPolicyResult> => null;
const lockedPolicy = async (): Promise<ManagedPolicyResult> => ({
  path: '/etc/overdeck/policy.json',
  organization: 'Acme IT',
  supportUrl: 'https://it.acme.example',
  settings: { 'browser.agentAccess': { value: false, locked: true } },
});

describe('agent access settings door', () => {
  let dir: string;
  let configPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6042-agent-access-'));
    configPath = join(dir, 'config.yaml');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads the defaults when config.yaml is missing', async () => {
    expect(await readAgentAccessSettings({ configPath, readPolicy: noPolicy })).toEqual({
      enabled: true,
      projects: {},
      privateNetwork: 'loopback',
      policy: null,
    });
  });

  it('writes enabled: false and keeps comments and other keys', async () => {
    await writeFile(
      configPath,
      ['# keep me', 'browser:', '  max_tabs: 8', '  # access comment', '  agent_access:', '    private_network: all', 'jev:', '  model: x', ''].join('\n'),
    );
    const view = await saveAgentAccessSettings({ enabled: false }, { configPath, readPolicy: noPolicy });
    expect(view).toEqual({ enabled: false, projects: {}, privateNetwork: 'all', policy: null });

    const text = await readFile(configPath, 'utf8');
    expect(text).toContain('# keep me');
    expect(text).toContain('max_tabs: 8');
    expect(text).toContain('# access comment');
    expect(text).toContain('private_network: all');
    expect(text).toContain('model: x');
    expect(text).toMatch(/agent_access:\n(?:.*\n)*\s+enabled: false/);
  });

  it('adds, changes and removes project overrides', async () => {
    await saveAgentAccessSettings({ projects: { acme: false, beta: true } }, { configPath, readPolicy: noPolicy });
    const view = await saveAgentAccessSettings({ projects: { acme: null, beta: false }, privateNetwork: 'none' }, {
      configPath,
      readPolicy: noPolicy,
    });
    expect(view).toMatchObject({ projects: { beta: false }, privateNetwork: 'none' });
    expect(await readAgentAccessSettings({ configPath, readPolicy: noPolicy })).toMatchObject({ projects: { beta: false } });
  });

  it.each([
    [{ privateNetwork: 'lan' }, /privateNetwork must be one of loopback, all, none/],
    [{ enabled: 'yes' }, /enabled must be a boolean/],
    [{ projects: { acme: 'off' } }, /projects\.acme must be true, false or null/],
    [{ telemetry: false }, /unknown key telemetry/],
    [[], /body must be an object/],
  ])('rejects %j without writing', async (input, message) => {
    await expect(saveAgentAccessSettings(input, { configPath, readPolicy: noPolicy })).rejects.toThrow(
      AgentAccessSettingsValidationError,
    );
    await expect(saveAgentAccessSettings(input, { configPath, readPolicy: noPolicy })).rejects.toThrow(message);
    await expect(readFile(configPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports a YAML syntax error', async () => {
    await writeFile(configPath, 'browser: [unclosed\n');
    await expect(saveAgentAccessSettings({ enabled: true }, { configPath, readPolicy: noPolicy })).rejects.toThrow(
      AgentAccessConfigSyntaxError,
    );
    await expect(readAgentAccessSettings({ configPath, readPolicy: noPolicy })).rejects.toThrow(AgentAccessConfigSyntaxError);
  });

  it('shows a locked policy and refuses to change enabled while it locks it', async () => {
    expect(await readAgentAccessSettings({ configPath, readPolicy: lockedPolicy })).toEqual({
      enabled: false,
      projects: {},
      privateNetwork: 'loopback',
      policy: { organization: 'Acme IT', supportUrl: 'https://it.acme.example', lockedAgentAccess: false, invalid: null },
    });
    await expect(saveAgentAccessSettings({ enabled: true }, { configPath, readPolicy: lockedPolicy })).rejects.toThrow(
      AgentAccessPolicyLockedError,
    );
    await expect(
      saveAgentAccessSettings({ privateNetwork: 'none' }, { configPath, readPolicy: lockedPolicy }),
    ).resolves.toMatchObject({ privateNetwork: 'none' });
  });

  it('shows an invalid policy', async () => {
    const readPolicy = async (): Promise<ManagedPolicyResult> => ({ path: '/etc/overdeck/policy.json', invalid: 'schemaVersion must be 1' });
    expect((await readAgentAccessSettings({ configPath, readPolicy })).policy).toEqual({
      organization: '',
      supportUrl: null,
      lockedAgentAccess: null,
      invalid: '/etc/overdeck/policy.json: schemaVersion must be 1',
    });
  });
});
