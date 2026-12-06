import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureAgentIsolationEnabledExplicit } from '../explicit-default.js';

describe('ensureAgentIsolationEnabledExplicit (PAN-6196 WI-4)', () => {
  let dir: string;
  let configPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6196-seed-'));
    configPath = join(dir, 'config.yaml');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes enabled: true and preserves comments and unrelated keys when the key is absent', async () => {
    await writeFile(configPath, ['# keep me', 'jev:', '  model: jev-1.13-free', ''].join('\n'));
    expect(await ensureAgentIsolationEnabledExplicit({ configPath })).toBe('written');
    const text = await readFile(configPath, 'utf8');
    expect(text).toContain('# keep me');
    expect(text).toContain('model: jev-1.13-free');
    expect(text).toMatch(/agents:\n\s+isolation:\n\s+enabled: true/);
  });

  it('returns present and leaves the file byte-identical when enabled: false is already set', async () => {
    const original = 'agents:\n  isolation:\n    enabled: false\n';
    await writeFile(configPath, original);
    expect(await ensureAgentIsolationEnabledExplicit({ configPath })).toBe('present');
    expect(await readFile(configPath, 'utf8')).toBe(original);
  });

  it('creates config.yaml with the block when it is missing from an existing directory', async () => {
    expect(existsSync(configPath)).toBe(false);
    expect(await ensureAgentIsolationEnabledExplicit({ configPath })).toBe('written');
    expect(existsSync(configPath)).toBe(true);
    expect(await readFile(configPath, 'utf8')).toMatch(/agents:\n\s+isolation:\n\s+enabled: true/);
  });

  it('skips without throwing on a YAML syntax error, and logs one line', async () => {
    await writeFile(configPath, 'agents:\n  isolation:\n    enabled: [true\n');
    const log = vi.fn();
    await expect(ensureAgentIsolationEnabledExplicit({ configPath, log })).resolves.toBe('skipped');
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('writes enabled: true (not skipped) when agents: or agents.isolation: is an empty block', async () => {
    await writeFile(configPath, 'agents:\n');
    expect(await ensureAgentIsolationEnabledExplicit({ configPath })).toBe('written');
    expect(await readFile(configPath, 'utf8')).toMatch(/agents:\n\s+isolation:\n\s+enabled: true/);

    await writeFile(configPath, 'agents:\n  isolation:\n');
    expect(await ensureAgentIsolationEnabledExplicit({ configPath })).toBe('written');
    expect(await readFile(configPath, 'utf8')).toMatch(/agents:\n\s+isolation:\n\s+enabled: true/);
  });

  it('logs one line naming the default and the path on the written path', async () => {
    const log = vi.fn();
    await ensureAgentIsolationEnabledExplicit({ configPath, log });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toBe(`[overdeck] agents.isolation.enabled: true written to ${configPath} (the code default)`);
  });

  it('skips without throwing when agents.isolation is a scalar', async () => {
    await writeFile(configPath, 'agents:\n  isolation: 3\n');
    const log = vi.fn();
    await expect(ensureAgentIsolationEnabledExplicit({ configPath, log })).resolves.toBe('skipped');
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('skips without throwing when configPath lies under a regular file (ENOTDIR)', async () => {
    const regularFile = join(dir, 'file.txt');
    await writeFile(regularFile, 'not a directory');
    const notDirConfigPath = join(regularFile, 'config.yaml');
    const log = vi.fn();
    await expect(ensureAgentIsolationEnabledExplicit({ configPath: notDirConfigPath, log })).resolves.toBe('skipped');
    expect(log).toHaveBeenCalledTimes(1);
  });
});
