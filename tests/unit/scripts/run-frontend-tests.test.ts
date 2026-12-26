import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const RUNNER = fileURLToPath(new URL('../../../scripts/run-frontend-tests.mjs', import.meta.url));
const BASE_ARGS = ['--prefix', './src/dashboard/frontend', 'run', 'test', '--'];

const fixtureDirs: string[] = [];

afterEach(() => {
  for (const dir of fixtureDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A temporary frontend root that holds the given files and an exclusions list. */
function makeFixture(files: string[], list: string): { dir: string; listPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'frontend-tests-'));
  fixtureDirs.push(dir);
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), '');
  }
  const listPath = join(dir, 'exclusions.txt');
  writeFileSync(listPath, list);
  return { dir, listPath };
}

function run(args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('node', [RUNNER, ...args], { encoding: 'utf-8', stdio: 'pipe' });
    return { status: 0, stdout, stderr: '' };
  } catch (err: any) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

function dryRun(fixture: { dir: string; listPath: string }, extra: string[] = []) {
  return run(['--exclusions', fixture.listPath, '--frontend-root', fixture.dir, '--dry-run', ...extra]);
}

describe('run-frontend-tests.mjs', () => {
  it('excludes nothing and names no test file when the list is empty', () => {
    const fixture = makeFixture(['src/__tests__/new.test.ts'], '# only a comment\n\n');

    const { status, stdout } = dryRun(fixture);

    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ command: 'npm', args: BASE_ARGS, excluded: [] });
  });

  it('passes one --exclude pair per entry and reports its issue and reason', () => {
    const fixture = makeFixture(
      ['src/__tests__/one.test.ts', 'src/__tests__/two.spec.tsx', 'src/__tests__/new.test.ts'],
      [
        '# a comment',
        '',
        'src/__tests__/one.test.ts  # PAN-1: expects the old label',
        'src/__tests__/two.spec.tsx  # #2: fails to load',
        '',
      ].join('\n'),
    );

    const { status, stdout } = dryRun(fixture);

    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      command: 'npm',
      args: [...BASE_ARGS, '--exclude', 'src/__tests__/one.test.ts', '--exclude', 'src/__tests__/two.spec.tsx'],
      excluded: [
        { path: 'src/__tests__/one.test.ts', issue: 'PAN-1', reason: 'expects the old label' },
        { path: 'src/__tests__/two.spec.tsx', issue: '#2', reason: 'fails to load' },
      ],
    });
  });

  it('forwards extra arguments after the exclusions', () => {
    const fixture = makeFixture(['src/__tests__/one.test.ts'], 'src/__tests__/one.test.ts  # PAN-1: broken\n');

    const { status, stdout } = dryRun(fixture, ['--shard=1/3']);

    expect(status).toBe(0);
    expect(JSON.parse(stdout).args).toEqual([...BASE_ARGS, '--exclude', 'src/__tests__/one.test.ts', '--shard=1/3']);
  });

  it('exits 1 and names the line of an entry without an issue or a reason', () => {
    const fixture = makeFixture(
      ['src/__tests__/one.test.ts', 'src/__tests__/two.test.ts'],
      ['# a comment', 'src/__tests__/one.test.ts  # broken', 'src/__tests__/two.test.ts  # PAN-1:', ''].join('\n'),
    );

    const { status, stdout, stderr } = dryRun(fixture);

    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain(`${fixture.listPath}:2`);
    expect(stderr).toContain(`${fixture.listPath}:3`);
  });

  it('exits 1 for a repeated path', () => {
    const entry = 'src/__tests__/one.test.ts  # PAN-1: broken';
    const fixture = makeFixture(['src/__tests__/one.test.ts'], `${entry}\n${entry}\n`);

    const { status, stderr } = dryRun(fixture);

    expect(status).toBe(1);
    expect(stderr).toContain(`${fixture.listPath}:2: src/__tests__/one.test.ts is listed twice`);
  });

  it('exits 1 for a path that does not exist and says to remove the entry', () => {
    const fixture = makeFixture([], 'src/__tests__/gone.test.ts  # PAN-1: broken\n');

    const { status, stderr } = dryRun(fixture);

    expect(status).toBe(1);
    expect(stderr).toContain(`${fixture.listPath}:1: src/__tests__/gone.test.ts does not exist; remove the entry`);
  });

  it('exits 1 for a path that is not a test file', () => {
    const fixture = makeFixture(['src/lib/helper.ts'], 'src/lib/helper.ts  # PAN-1: broken\n');

    const { status, stderr } = dryRun(fixture);

    expect(status).toBe(1);
    expect(stderr).toContain(`${fixture.listPath}:1: src/lib/helper.ts is not a frontend unit test path`);
  });

  it('exits 1 and names a list file that does not exist', () => {
    const fixture = makeFixture([], '');
    const listPath = join(fixture.dir, 'missing.txt');

    const { status, stderr } = dryRun({ dir: fixture.dir, listPath });

    expect(status).toBe(1);
    expect(stderr).toContain(`${listPath} not found`);
  });

  it('accepts the checked-in exclusions list', () => {
    const { status, stderr } = run(['--dry-run']);

    expect(stderr).toBe('');
    expect(status).toBe(0);
  });
});
