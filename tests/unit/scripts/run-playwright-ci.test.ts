import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const RUNNER = fileURLToPath(new URL('../../../src/dashboard/frontend/scripts/run-playwright-ci.mjs', import.meta.url));
const FRONTEND_PACKAGE_JSON = fileURLToPath(new URL('../../../src/dashboard/frontend/package.json', import.meta.url));
const CI_WORKFLOW = fileURLToPath(new URL('../../../.github/workflows/ci.yml', import.meta.url));

function makeFixtureDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'playwright-ci-'));
  const testsDir = join(root, 'tests');
  mkdirSync(testsDir, { recursive: true });
  return testsDir;
}

function writeSpec(testsDir: string, relPath: string, contents: string): void {
  const full = join(testsDir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, contents);
}

function run(args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('node', [RUNNER, ...args], { encoding: 'utf-8' });
    return { status: 0, stdout, stderr: '' };
  } catch (err: any) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

describe('run-playwright-ci.mjs', () => {
  it('selects unmarked specs, excludes the marked one, and starts the args with "test"', () => {
    const testsDir = makeFixtureDir();
    writeSpec(testsDir, 'a.spec.ts', "test('a', () => {});\n");
    writeSpec(testsDir, 'sub/b.spec.ts', "test('b', () => {});\n");
    writeSpec(testsDir, 'c.spec.ts', "// playwright-ci: exclude needs a seeded repo\ntest('c', () => {});\n");
    writeSpec(testsDir, 'helper.ts', 'export const helper = 1;\n');

    const { status, stdout } = run(['--tests-dir', testsDir, '--dry-run']);

    expect(status).toBe(0);
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.specs).toEqual(['tests/a.spec.ts', 'tests/sub/b.spec.ts']);
    expect(parsed.excluded).toEqual([{ path: 'tests/c.spec.ts', reason: 'needs a seeded repo' }]);
    expect(parsed.args[0]).toBe('test');
  });

  it('forwards extra arguments after the selected spec paths', () => {
    const testsDir = makeFixtureDir();
    writeSpec(testsDir, 'a.spec.ts', "test('a', () => {});\n");

    const { status, stdout } = run(['--tests-dir', testsDir, '--dry-run', '--grep', 'foo']);

    expect(status).toBe(0);
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.args.slice(-2)).toEqual(['--grep', 'foo']);
    expect(parsed.args.slice(0, -2)).toEqual(['test', 'tests/a.spec.ts']);
  });

  it('shards the real specs into disjoint groups that together are the whole selection (PAN-7199)', () => {
    const all = JSON.parse(run(['--dry-run']).stdout).specs as string[];
    const workflow = parse(readFileSync(CI_WORKFLOW, 'utf-8')) as { jobs: Record<string, { strategy: { matrix: { shard: number[] } } }> };
    const parts = workflow.jobs['test-e2e-shard']!.strategy.matrix.shard;
    const shards = parts.map((i) => JSON.parse(run(['--shard', `${i}/${parts.length}`, '--dry-run']).stdout) as { specs: string[]; args: string[] });

    expect(shards.flatMap((shard) => shard.specs).sort()).toEqual(all);
    for (const shard of shards) expect(shard.args).toEqual(['test', ...shard.specs]);
  });

  it('gives specs without a measured duration to the lightest shard, and refuses an empty shard', () => {
    const testsDir = makeFixtureDir();
    for (const name of ['a', 'b', 'c', 'd']) writeSpec(testsDir, `${name}.spec.ts`, `test('${name}', () => {});\n`);

    for (const shard of ['1/2', '2/2']) {
      expect(JSON.parse(run(['--tests-dir', testsDir, `--shard=${shard}`, '--dry-run']).stdout).specs).toHaveLength(2);
    }
    const empty = run(['--tests-dir', testsDir, '--shard', '5/5', '--dry-run']);
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain('shard 5/5 has no specs');
  });

  it.each(['0/4', '5/4', 'x', ''])('exits 1 on the shard value %j', (value) => {
    const { status, stderr } = run(['--shard', value, '--dry-run']);

    expect(status).toBe(1);
    expect(stderr).toContain('--shard needs <i>/<n>');
  });

  it('exits 1 on a malformed marker (typo in "exclude") naming the file', () => {
    const testsDir = makeFixtureDir();
    writeSpec(testsDir, 'bad.spec.ts', "// playwright-ci: exlude typo\ntest('bad', () => {});\n");

    const { status, stderr } = run(['--tests-dir', testsDir, '--dry-run']);

    expect(status).toBe(1);
    expect(stderr).toContain('malformed playwright-ci marker');
    expect(stderr).toContain('tests/bad.spec.ts');
  });

  it('exits 1 on a marker with no reason', () => {
    const testsDir = makeFixtureDir();
    writeSpec(testsDir, 'noreason.spec.ts', "// playwright-ci: exclude\ntest('x', () => {});\n");

    const { status, stderr } = run(['--tests-dir', testsDir, '--dry-run']);

    expect(status).toBe(1);
    expect(stderr).toContain('malformed playwright-ci marker');
    expect(stderr).toContain('tests/noreason.spec.ts');
  });

  it('exits 1 with "no CI specs found" when every spec is marked', () => {
    const testsDir = makeFixtureDir();
    writeSpec(testsDir, 'a.spec.ts', '// playwright-ci: exclude reason a\n');
    writeSpec(testsDir, 'b.spec.ts', '// playwright-ci: exclude reason b\n');

    const { status, stderr } = run(['--tests-dir', testsDir, '--dry-run']);

    expect(status).toBe(1);
    expect(stderr).toContain('no CI specs found');
  });

  it('exits 1 with "not found" when the tests dir does not exist', () => {
    const root = mkdtempSync(join(tmpdir(), 'playwright-ci-missing-'));
    const missing = join(root, 'nope');

    const { status, stderr } = run(['--tests-dir', missing, '--dry-run']);

    expect(status).toBe(1);
    expect(stderr).toContain('not found');
    expect(stderr).toContain(missing);
  });

  it('dry-runs against the real frontend tests directory and finds specs', () => {
    const { status, stdout } = run(['--dry-run']);

    expect(status).toBe(0);
    const parsed = JSON.parse(stdout.trim());
    expect(Array.isArray(parsed.specs)).toBe(true);
    expect(parsed.specs.length).toBeGreaterThan(0);
  });

  it('exits 1 when a valid-form marker sits on line 3 instead of line 1', () => {
    const testsDir = makeFixtureDir();
    writeSpec(
      testsDir,
      'late.spec.ts',
      "// a header comment\n// another line\n// playwright-ci: exclude too late\ntest('x', () => {});\n",
    );

    const { status, stderr } = run(['--tests-dir', testsDir, '--dry-run']);

    expect(status).toBe(1);
    expect(stderr).toContain('playwright-ci marker must be the first line');
    expect(stderr).toContain('tests/late.spec.ts:3');
  });

  it('pins the frontend package.json test:playwright script to the runner', () => {
    const pkg = createRequire(import.meta.url)(FRONTEND_PACKAGE_JSON);

    expect(pkg.scripts['test:playwright']).toBe('node scripts/run-playwright-ci.mjs');
  });
});
