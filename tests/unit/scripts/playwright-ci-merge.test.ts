import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const RUNNER = fileURLToPath(new URL('../../../src/dashboard/frontend/scripts/run-playwright-ci.mjs', import.meta.url));

function makeTempRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'playwright-ci-merge-'));
  execFileSync('git', ['init', '--quiet', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  return root;
}

function writeFile(root: string, relPath: string, contents: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, contents);
}

function commitAll(root: string, message: string): void {
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['commit', '--quiet', '-m', message], { cwd: root });
}

function mergeTree(root: string, branchA: string, branchB: string): { status: number; tree: string } {
  try {
    const output = execFileSync('git', ['merge-tree', '--write-tree', branchA, branchB], {
      cwd: root,
      encoding: 'utf-8',
    });
    return { status: 0, tree: output.trim().split('\n')[0] };
  } catch (err: any) {
    return { status: err.status ?? 1, tree: '' };
  }
}

function materialize(root: string, tree: string): string {
  const dest = mkdtempSync(join(tmpdir(), 'playwright-ci-merge-out-'));
  const archive = execFileSync('git', ['archive', '--format=tar', tree], { cwd: root, maxBuffer: 32 * 1024 * 1024 });
  const result = spawnSync('tar', ['-x', '-C', dest], { input: archive });
  if (result.status !== 0) {
    throw new Error(`tar extraction failed: ${result.stderr?.toString() ?? ''}`);
  }
  return dest;
}

function dryRunRunner(testsDir: string): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('node', [RUNNER, '--tests-dir', testsDir, '--dry-run'], { encoding: 'utf-8' });
    return { status: 0, stdout, stderr: '' };
  } catch (err: any) {
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

describe('playwright-ci spec merge behavior', () => {
  it('two branches that each add a different new spec (one CI, one marked) merge cleanly and the runner selects correctly', () => {
    const root = makeTempRepo();
    writeFile(root, 'tests/a.spec.ts', "test('a', () => {});\n");
    writeFile(root, 'tests/old.spec.ts', "// playwright-ci: exclude legacy setup\ntest('old', () => {});\n");
    commitAll(root, 'base');

    execFileSync('git', ['checkout', '-b', 'x'], { cwd: root });
    writeFile(root, 'tests/pan-9001-x.spec.ts', "test('x', () => {});\n");
    commitAll(root, 'x adds pan-9001-x');

    execFileSync('git', ['checkout', 'main'], { cwd: root });
    execFileSync('git', ['checkout', '-b', 'y'], { cwd: root });
    writeFile(root, 'tests/pan-9002-y.spec.ts', "// playwright-ci: exclude local only\ntest('y', () => {});\n");
    commitAll(root, 'y adds pan-9002-y');

    const { status, tree } = mergeTree(root, 'x', 'y');
    expect(status).toBe(0);

    const dest = materialize(root, tree);
    const { status: runStatus, stdout } = dryRunRunner(join(dest, 'tests'));

    expect(runStatus).toBe(0);
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.specs.slice().sort()).toEqual(['tests/a.spec.ts', 'tests/pan-9001-x.spec.ts']);
    expect(
      parsed.excluded.map((e: { path: string }) => e.path).sort(),
    ).toEqual(['tests/old.spec.ts', 'tests/pan-9002-y.spec.ts']);
  });

  it('contrast: two branches that each append a different spec path to the same package.json line conflict', () => {
    const root = makeTempRepo();
    const pkg = (specs: string) => `${JSON.stringify({ scripts: { 'test:playwright': `playwright test ${specs}` } }, null, 2)}\n`;

    writeFile(root, 'package.json', pkg('tests/a.spec.ts'));
    commitAll(root, 'base');

    execFileSync('git', ['checkout', '-b', 'x'], { cwd: root });
    writeFile(root, 'package.json', pkg('tests/a.spec.ts tests/pan-9001-x.spec.ts'));
    commitAll(root, 'x appends pan-9001-x');

    execFileSync('git', ['checkout', 'main'], { cwd: root });
    execFileSync('git', ['checkout', '-b', 'y'], { cwd: root });
    writeFile(root, 'package.json', pkg('tests/a.spec.ts tests/pan-9002-y.spec.ts'));
    commitAll(root, 'y appends pan-9002-y');

    const { status } = mergeTree(root, 'x', 'y');

    expect(status).toBe(1);
  });
});
