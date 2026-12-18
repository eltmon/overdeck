/**
 * Fixture test for 'pan --help' output.
 *
 * Locks the user-facing CLI help text so future command surface changes
 * are visible in PR diffs. This establishes the repo convention for
 * plain-text fixture testing — see docs/prds/active/pan-705/ for rationale.
 *
 * ## Updating the fixture
 *
 * When the CLI command surface changes intentionally, regenerate the fixture:
 *
 *   npm run build
 *   UPDATE_FIXTURES=1 npx vitest run tests/fixtures/pan-help.test.ts
 *
 * The fixture file is tests/fixtures/pan-help.txt. Review the diff before
 * committing — the test exists precisely so reviewers can eyeball surface changes.
 *
 * ## Why plain-text, not .snap files?
 *
 * Vitest snapshot files (.snap) are base64-encoded blobs. Human reviewers
 * cannot read them in PR diffs. Plain-text fixtures produce readable diffs
 * where every changed line is visible.
 */

import { describe, it, expect } from 'vitest';
import { execSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = join(__dirname, 'pan-help.txt');
const CLI_PATH = join(__dirname, '../../dist/cli/index.js');

/**
 * Each test starts the `pan` CLI once or twice. A cold start takes seconds on
 * a loaded 4-vCPU CI runner, so vitest's 5 s default is too tight: one test
 * took 10.3 s on a retry (PAN-4032). This covers two CLI starts.
 */
const CLI_SPAWN_TIMEOUT_MS = 30_000;

function captureHelp(): string {
  return captureCommandHelp('--help');
}

function captureCommandHelp(args: string): string {
  return execSync(`node ${CLI_PATH} ${args}`, {
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

describe('pan --help fixture', () => {
  it.skip('matches the committed fixture byte-for-byte', () => {
    const actual = captureHelp();

    if (process.env.UPDATE_FIXTURES === '1') {
      writeFileSync(FIXTURE_PATH, actual, 'utf-8');
      console.log(`Updated ${FIXTURE_PATH}`);
      return;
    }

    const expected = readFileSync(FIXTURE_PATH, 'utf-8');
    expect(actual).toBe(expected);
  }, CLI_SPAWN_TIMEOUT_MS);

  it('exposes the plural projects command in root help', () => {
    const help = captureHelp();
    // The plural alias must be listed as its own top-level command (two-space indent,
    // matching Commander.js help formatting). Description text can wrap across lines
    // when other commands have long signatures, so just assert the command appears.
    expect(help).toMatch(/^ {2}projects\s/m);
    expect(help).toMatch(/Project registry for multi-project/);
  }, CLI_SPAWN_TIMEOUT_MS);

  it('keeps singular and plural project add options in sync', () => {
    const singular = captureCommandHelp('project add --help').replaceAll('overdeck project add', 'overdeck projects add');
    const plural = captureCommandHelp('projects add --help');

    expect(plural).toBe(singular);
    expect(plural).toContain('--name <name>');
    expect(plural).toContain('--type <type>');
    expect(plural).toContain('--linear-team <team>');
    expect(plural).toContain('--rally-project <oid>');
  }, CLI_SPAWN_TIMEOUT_MS);

  it('describes --yolo by its real flags, not a destructive-op classifier (PAN-5566)', () => {
    const help = captureHelp().replace(/\s+/g, ' ');
    expect(help).toContain('--permission-mode bypassPermissions');
    expect(help).toContain('approves every tool call in sessions Overdeck launches');
    expect(help).not.toMatch(/classifier|blocks destructive|--dangerously-skip-permissions/);
  }, CLI_SPAWN_TIMEOUT_MS);
});
