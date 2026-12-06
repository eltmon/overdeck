import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AgentIsolationConfigError,
  AgentIsolationSettingsValidationError,
  readAgentIsolationSettings,
  saveAgentIsolationSettings,
} from '../settings.js';

describe('agent-isolation settings door (PAN-6196 WI-2)', () => {
  let dir: string;
  let configPath: string;
  const overdeckHome = '/home/op/.overdeck';

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6196-settings-'));
    configPath = join(dir, 'config.yaml');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads all defaults when config.yaml is missing', async () => {
    expect(await readAgentIsolationSettings({ configPath, overdeckHome })).toEqual({
      enabled: true,
      allow_docker: false,
      allow_write: [],
      sources: { enabled: 'default', allow_docker: 'default', allow_write: 'default' },
      ignored_allow_write: [],
      config_path: configPath,
    });
  });

  it('reads enabled: false as config-sourced, the other two as default', async () => {
    await writeFile(configPath, 'agents:\n  isolation:\n    enabled: false\n');
    const view = await readAgentIsolationSettings({ configPath, overdeckHome });
    expect(view.enabled).toBe(false);
    expect(view.sources).toEqual({ enabled: 'config', allow_docker: 'default', allow_write: 'default' });
  });

  it('save { enabled: true } preserves a comment line and an unrelated key byte-for-byte', async () => {
    await writeFile(
      configPath,
      ['# keep me', 'jev:', '  model: jev-1.13-free', 'agents:', '  isolation:', '    # flag comment', '    enabled: false', ''].join('\n'),
    );

    const view = await saveAgentIsolationSettings({ enabled: true }, { configPath, overdeckHome });
    expect(view.enabled).toBe(true);

    const text = await readFile(configPath, 'utf8');
    expect(text).toContain('# keep me');
    expect(text).toContain('model: jev-1.13-free');
    expect(text).toContain('# flag comment');
    expect(text).toContain('enabled: true');
  });

  it('creates the agents.isolation block when it is missing', async () => {
    await writeFile(configPath, 'jev:\n  model: x\n');
    await saveAgentIsolationSettings({ enabled: false }, { configPath, overdeckHome });
    const text = await readFile(configPath, 'utf8');
    expect(text).toContain('jev:');
    expect(text).toMatch(/agents:\n\s+isolation:\n\s+enabled: false/);
  });

  it('creates config.yaml when it does not exist', async () => {
    await saveAgentIsolationSettings({ allow_docker: true }, { configPath, overdeckHome });
    expect(existsSync(configPath)).toBe(true);
    expect((await readAgentIsolationSettings({ configPath, overdeckHome })).allow_docker).toBe(true);
  });

  it('rejects a relative allow_write entry with 400, file unchanged', async () => {
    expect(() => saveAgentIsolationSettings({ allow_write: ['relative'] }, { configPath, overdeckHome })).toThrow(
      AgentIsolationSettingsValidationError,
    );
    expect(existsSync(configPath)).toBe(false);
  });

  it('rejects an allow_write entry covering the Overdeck home with 400, file unchanged', async () => {
    expect(() => saveAgentIsolationSettings({ allow_write: [`${overdeckHome}/bin`] }, { configPath, overdeckHome })).toThrow(
      AgentIsolationSettingsValidationError,
    );
    expect(existsSync(configPath)).toBe(false);
  });

  it.each([[{}], [{ other: 1 }], [{ enabled: 'yes' }]])('rejects %j with 400, file unchanged', (input) => {
    expect(() => saveAgentIsolationSettings(input, { configPath, overdeckHome })).toThrow(AgentIsolationSettingsValidationError);
    expect(existsSync(configPath)).toBe(false);
  });

  it('rejects a YAML syntax error with AgentIsolationConfigError on read and save, file unchanged', async () => {
    const broken = 'agents:\n  isolation:\n    enabled: [true\n';
    await writeFile(configPath, broken);
    await expect(readAgentIsolationSettings({ configPath, overdeckHome })).rejects.toBeInstanceOf(AgentIsolationConfigError);
    await expect(saveAgentIsolationSettings({ enabled: true }, { configPath, overdeckHome })).rejects.toBeInstanceOf(AgentIsolationConfigError);
    expect(await readFile(configPath, 'utf8')).toBe(broken);
  });

  it('agents.isolation: 3 throws AgentIsolationConfigError on read and save', async () => {
    await writeFile(configPath, 'agents:\n  isolation: 3\n');
    await expect(readAgentIsolationSettings({ configPath, overdeckHome })).rejects.toBeInstanceOf(AgentIsolationConfigError);
    await expect(saveAgentIsolationSettings({ enabled: true }, { configPath, overdeckHome })).rejects.toBeInstanceOf(AgentIsolationConfigError);
  });

  it('a non-list allow_write blocks save { enabled: true } with 422, but save { allow_write: [...] } fixes it', async () => {
    await writeFile(configPath, "agents:\n  isolation:\n    allow_write: '/x'\n");
    await expect(saveAgentIsolationSettings({ enabled: true }, { configPath, overdeckHome })).rejects.toBeInstanceOf(AgentIsolationConfigError);
    expect(await readFile(configPath, 'utf8')).toBe("agents:\n  isolation:\n    allow_write: '/x'\n");

    const view = await saveAgentIsolationSettings({ allow_write: ['/x'] }, { configPath, overdeckHome });
    expect(view.allow_write).toEqual(['/x']);
  });

  it('an existing relative allow_write entry shows in ignored_allow_write', async () => {
    await writeFile(configPath, 'agents:\n  isolation:\n    allow_write:\n      - relative\n      - /ok\n');
    const view = await readAgentIsolationSettings({ configPath, overdeckHome });
    expect(view.allow_write).toEqual(['relative', '/ok']);
    expect(view.ignored_allow_write).toEqual([{ entry: 'relative', reason: expect.stringContaining("ignoring relative path 'relative'") }]);
  });
});
