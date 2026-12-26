/**
 * PAN-4299: startTraefik migrates the compose file (ports on the configured
 * bind address) before `docker compose up -d`, and a failed migration never
 * blocks the start.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const calls: string[] = [];

const { migrateTraefikCompose, dockerHangs } = vi.hoisted(() => ({ migrateTraefikCompose: vi.fn(), dockerHangs: { value: false } }));

vi.mock('../../../src/lib/traefik.js', () => ({ migrateTraefikCompose }));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execFile = (
    file: string,
    args: readonly string[],
    opts: { timeout?: number },
    cb: (err: Error | null, out: { stdout: string; stderr: string }) => void,
  ) => {
    calls.push(`exec:${[file, ...args].join(' ')}`);
    // A `docker` that hangs: Node stops it at the limit and reports `killed`.
    const hangs = dockerHangs.value && opts.timeout !== undefined;
    cb(hangs ? Object.assign(new Error('Command failed'), { killed: true }) : null, { stdout: '', stderr: '' });
  };
  // No real process: neither docker nor a shell may run from this file.
  const exec = () => { throw new Error('unexpected shell call'); };
  return { ...actual, exec, execFile };
});

import { startTraefik, stopTraefik } from '../../../src/lib/platform-lifecycle.js';

describe('startTraefik compose migration — PAN-4299', () => {
  let traefikDir: string;

  beforeEach(() => {
    traefikDir = mkdtempSync(join(tmpdir(), 'pan-lifecycle-traefik-'));
    calls.length = 0;
    dockerHangs.value = false;
    migrateTraefikCompose.mockReset();
  });

  afterEach(() => {
    rmSync(traefikDir, { recursive: true, force: true });
  });

  const config = () => ({
    dashboardPort: 43990,
    dashboardApiPort: 43991,
    traefikEnabled: true,
    traefikDomain: 'overdeck.localhost',
    traefikDir,
  });

  it('migrates <traefikDir>/docker-compose.yml before docker compose up -d', async () => {
    migrateTraefikCompose.mockImplementation((path: string) => {
      calls.push(`migrate:${path}`);
      return true;
    });

    await startTraefik(config());

    expect(calls).toEqual([
      `migrate:${join(traefikDir, 'docker-compose.yml')}`,
      'exec:docker compose up -d',
    ]);
  });

  it('still runs docker compose up -d when the migration throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    migrateTraefikCompose.mockImplementation(() => {
      throw new Error('EACCES');
    });

    await expect(startTraefik(config())).resolves.toBeUndefined();

    expect(calls).toEqual(['exec:docker compose up -d']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
    warn.mockRestore();
  });

  it('names the limit when docker hangs: the start fails, the stop only warns (PAN-7054)', async () => {
    dockerHangs.value = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(startTraefik(config(), 5_000)).rejects.toThrow('docker compose up did not finish within 5s and was stopped');
    await expect(stopTraefik(config(), 5_000)).resolves.toBeUndefined();
    expect(calls).toEqual(['exec:docker compose up -d', 'exec:docker compose down']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('docker compose down did not finish within 5s'));
    warn.mockRestore();
  });

  it('does not migrate when Traefik is disabled', async () => {
    await startTraefik({ ...config(), traefikEnabled: false });

    expect(migrateTraefikCompose).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});
