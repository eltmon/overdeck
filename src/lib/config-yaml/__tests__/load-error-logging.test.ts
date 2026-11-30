/**
 * PAN-5720: loading a malformed global config.yaml logs the parse reason and position, never the
 * source lines around the fault (which hold API keys).
 */
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const configPath = vi.hoisted(() => {
  const { mkdtempSync: mk } = require('node:fs') as typeof import('node:fs');
  const { tmpdir: td } = require('node:os') as typeof import('node:os');
  const { join: j } = require('node:path') as typeof import('node:path');
  return j(mk(j(td(), 'pan-5720-load-')), 'config.yaml');
});

vi.mock('../defaults.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../defaults.js')>()),
  GLOBAL_CONFIG_PATH: configPath,
}));

import { clearConfigCache, loadConfigSync, loadGlobalConfigNoMigration } from '../load.js';

const SENTINEL = ['sk', 'kimi', 'SENTINEL123', '0123456789'].join('-');

afterAll(() => { rmSync(join(configPath, '..'), { recursive: true, force: true }); });

describe('config.yaml load errors (PAN-5720)', () => {
  it('logs the reason and position of a malformed config, not its contents', () => {
    writeFileSync(configPath, `api_keys:\n  kimi: ${SENTINEL}\n  bad: : x\n`);
    clearConfigCache();
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { lines.push(args.map((a) => (a instanceof Error ? `${a.message}` : String(a))).join(' ')); });
    loadConfigSync();
    spy.mockRestore();
    const logged = lines.filter((line) => line.includes('Error loading YAML config'));
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join('\n')).toMatch(/line \d+, column \d+/);
    expect(lines.join('\n')).not.toContain(SENTINEL);
  });

  it('does the same on the async load path', async () => {
    writeFileSync(configPath, `api_keys:\n  kimi: ${SENTINEL}\n  bad: : x\n`);
    clearConfigCache();
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { lines.push(args.map((a) => (a instanceof Error ? `${a.message}` : String(a))).join(' ')); });
    await loadGlobalConfigNoMigration();
    spy.mockRestore();
    expect(lines.filter((line) => line.includes('Error loading YAML config')).join('\n')).toMatch(/line \d+, column \d+/);
    expect(lines.join('\n')).not.toContain(SENTINEL);
  });
});
