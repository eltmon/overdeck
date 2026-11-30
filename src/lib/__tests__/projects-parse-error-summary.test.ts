/**
 * PAN-5743: a malformed projects.yaml is reported by its YAML error code and position, never
 * by the parser's message, which quotes the file's lines. Each of the three readers is checked.
 * OVERDECK_HOME is a temp directory, set before projects.js reads it at import.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => {
  const path = `${process.env['TMPDIR'] ?? '/tmp'}/pan-5743-projects-${process.pid}-${Date.now()}`;
  process.env['OVERDECK_HOME'] = path;
  return path;
});

mkdirSync(home, { recursive: true });
const projects = await import('../projects.js');
const CANARY = ['ghp', 'CANARY', 'projects', '0123456789'].join('_');

beforeEach(() => {
  writeFileSync(projects.PROJECTS_CONFIG_FILE, `projects:\n  overdeck: [${CANARY}\n`);
});
afterAll(() => { rmSync(home, { recursive: true, force: true }); });

describe('projects.yaml parse errors (PAN-5743)', () => {
  it('reads the temp home, not the real one', () => {
    expect(projects.PROJECTS_CONFIG_FILE).toBe(join(home, 'projects.yaml'));
  });

  it('the sync loader logs and throws the position only', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let thrown: Error | null = null;
    try { projects.loadProjectsConfigSync(); } catch (error) { thrown = error as Error; }
    expect(thrown?.message).toMatch(/Failed to parse projects\.yaml: .*line \d+/);
    expect(thrown?.message).not.toContain('CANARY');
    expect(JSON.stringify(logged.mock.calls)).not.toContain('CANARY');
    expect(JSON.stringify(logged.mock.calls)).toMatch(/line \d+/);
    logged.mockRestore();
  });

  it('the Effect loader fails with a ConfigParseError that carries no source text', async () => {
    const exit = await Effect.runPromiseExit(projects.loadProjectsConfig());
    expect(exit._tag).toBe('Failure');
    const failure = JSON.stringify(exit);
    expect(failure).toContain('ConfigParseError');
    expect(failure).not.toContain('CANARY');
  });

  it('an update (rename) refuses with a ConfigParseError that carries no source text', async () => {
    const error = await projects.renameProject('overdeck', 'Renamed').then(() => null, (e: unknown) => e);
    expect((error as { _tag?: string })?._tag).toBe('ConfigParseError');
    expect(JSON.stringify(error)).not.toContain('CANARY');
    expect(String((error as { message?: string }).message)).toMatch(/line \d+/);
  });
});
