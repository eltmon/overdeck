/**
 * PAN-6849: proves the real process exit code, not just the unit-level guard in
 * cli-run.test.ts. Runs the built CLI entry in a child process with its telemetry
 * chunk import made to fail, as it is when a command (`pan release stable`)
 * rebuilds `dist/` while it runs. Needs `dist/`: run `npm run build:cli` first in
 * a workspace that has none, as `tests/unit/cli/startup-lazy-load.test.ts` does.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '../../..');
const CLI_PATH = join(ROOT, 'dist/cli/index.js');
const HIDE_PRELOAD = join(ROOT, 'tests/helpers/hide-telemetry-chunk.mjs');

/** A cold CLI start can take seconds on a loaded CI runner (PAN-4032). */
const CLI_SPAWN_TIMEOUT_MS = 30_000;

function runWithHiddenChunk(args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'pan-hidden-chunk-'));
  const log = join(dir, 'hidden.txt');
  try {
    const result = spawnSync(process.execPath, ['--import', HIDE_PRELOAD, CLI_PATH, ...args], {
      encoding: 'utf-8',
      cwd: ROOT,
      timeout: CLI_SPAWN_TIMEOUT_MS,
      env: {
        ...process.env,
        OVERDECK_TELEMETRY: '0',
        OVERDECK_AGENT_TOKEN_FILE: '',
        PAN_HIDDEN_CHUNK_LOG: log,
        OVERDECK_HOME: join(dir, 'home'),
      },
    });
    const hidden = (() => {
      try {
        return readFileSync(log, 'utf-8').split('\n').filter(Boolean);
      } catch {
        return [];
      }
    })();
    return { ...result, hidden };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('pan release notes with its telemetry chunk hidden (PAN-6849)', () => {
  it('exits 0 and prints the notes for a successful command', () => {
    const { status, stdout, hidden } = runWithHiddenChunk(['release', 'notes', 'HEAD', 'HEAD']);

    expect(status).toBe(0);
    expect(stdout).toContain('## Summary');
    expect(hidden.some((specifier) => /telemetry/.test(specifier))).toBe(true);
  }, CLI_SPAWN_TIMEOUT_MS);

  it('exits 1 with the command error, not the hidden-module error, for a failing command', () => {
    const { status, stderr, hidden } = runWithHiddenChunk(['release', 'notes', 'no-such-ref', 'HEAD']);

    expect(status).toBe(1);
    expect(stderr).toContain('Could not generate release notes for range: no-such-ref..HEAD');
    expect(stderr).not.toContain('ERR_MODULE_NOT_FOUND');
    expect(hidden.some((specifier) => /telemetry/.test(specifier))).toBe(true);
  }, CLI_SPAWN_TIMEOUT_MS);
});
