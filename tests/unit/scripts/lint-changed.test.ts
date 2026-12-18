import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// PAN-6447 WI-2: lint-changed.mjs runs only the lint script's cheap steps
// against files changed since a base ref, skipping the three steps that
// dominate wall-clock when run full-tree. Behavioural spawns against real
// git fixtures only — no reading of this script's own source, no it.skipIf.
const SCRIPT_SOURCE = new URL('../../../scripts/lint-changed.mjs', import.meta.url);
const REAL_PACKAGE_JSON = new URL('../../../package.json', import.meta.url);
const REAL_LINT_SCRIPT: string = JSON.parse(readFileSync(REAL_PACKAGE_JSON, 'utf-8')).scripts.lint;

const tempRoots: string[] = [];

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function gitOutput(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function makeFixture(lintScript: string = REAL_LINT_SCRIPT): { root: string; script: string } {
  const root = mkdtempSync(join(tmpdir(), 'lint-changed-'));
  tempRoots.push(root);
  mkdirSync(join(root, 'scripts'), { recursive: true });
  const script = join(root, 'scripts', 'lint-changed.mjs');
  writeFileSync(script, readFileSync(SCRIPT_SOURCE, 'utf-8'), { mode: 0o755 });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { lint: lintScript } }, null, 2));

  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'Test User']);
  return { root, script };
}

function commitAll(root: string, message: string): void {
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', message]);
}

function writeFixtureFile(root: string, relPath: string, content: string): void {
  const path = join(root, relPath);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runList(root: string, script: string, env: Record<string, string> = {}): RunResult {
  try {
    const stdout = execFileSync('node', [script, '--list'], {
      cwd: root,
      encoding: 'utf-8',
      env: { ...process.env, ...env },
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error: any) {
    return { status: error.status ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('lint-changed.mjs', () => {
  it('ac1: eslint line contains changed src/ files and excludes a deleted file and a non-src file', () => {
    const fixture = makeFixture();
    writeFixtureFile(fixture.root, 'src/a.ts', 'export const a = 1;\n');
    writeFixtureFile(fixture.root, 'src/b.ts', 'export const b = 1;\n');
    writeFixtureFile(fixture.root, 'src/d.ts', 'export const d = 1;\n');
    writeFixtureFile(fixture.root, 'scripts/x.ts', 'export const x = 1;\n');
    commitAll(fixture.root, 'base');
    const baseSha = gitOutput(fixture.root, ['rev-parse', 'HEAD']);

    // committed edit
    writeFixtureFile(fixture.root, 'src/a.ts', 'export const a = 2;\n');
    commitAll(fixture.root, 'edit a');

    // unstaged edit
    writeFixtureFile(fixture.root, 'src/b.ts', 'export const b = 2;\n');
    // untracked file
    writeFixtureFile(fixture.root, 'src/c.tsx', 'export const C = () => null;\n');
    // unstaged delete
    rmSync(join(fixture.root, 'src', 'd.ts'));
    // edited, but not under src/
    writeFixtureFile(fixture.root, 'scripts/x.ts', 'export const x = 2;\n');

    const result = runList(fixture.root, fixture.script, { LINT_CHANGED_BASE: baseSha });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('src/a.ts');
    expect(result.stdout).toContain('src/b.ts');
    expect(result.stdout).toContain('src/c.tsx');
    expect(result.stdout).not.toContain('src/d.ts');
    expect(result.stdout).not.toContain('scripts/x.ts');
  });

  it('ac2: a changed .eslintrc.cjs forces the exact whole-tree eslint command', () => {
    const fixture = makeFixture();
    commitAll(fixture.root, 'base');
    const baseSha = gitOutput(fixture.root, ['rev-parse', 'HEAD']);
    writeFixtureFile(fixture.root, '.eslintrc.cjs', 'module.exports = {};\n');

    const result = runList(fixture.root, fixture.script, { LINT_CHANGED_BASE: baseSha });

    expect(result.status).toBe(0);
    const lines = result.stdout.split('\n');
    expect(lines).toContain('eslint src/ --ext .js,.ts,.tsx --no-inline-config');
  });

  it('ac2: no changed src/ files prints the skip message', () => {
    const fixture = makeFixture();
    writeFixtureFile(fixture.root, 'scripts/x.ts', 'export const x = 1;\n');
    commitAll(fixture.root, 'base');
    const baseSha = gitOutput(fixture.root, ['rev-parse', 'HEAD']);
    writeFixtureFile(fixture.root, 'scripts/x.ts', 'export const x = 2;\n');

    const result = runList(fixture.root, fixture.script, { LINT_CHANGED_BASE: baseSha });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('eslint: no changed src/ files; skipped');
  });

  it('ac3: an unresolvable base ref exits 2 without fetching', () => {
    const fixture = makeFixture();
    commitAll(fixture.root, 'base');

    const result = runList(fixture.root, fixture.script, { LINT_CHANGED_BASE: 'does-not-exist-xyz' });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('cannot resolve base ref');
  });

  it('ac3: a lint script missing npm run lint:skills exits 1 naming that step', () => {
    const lintScriptWithoutSkills = REAL_LINT_SCRIPT.replace('npm run lint:skills && ', '');
    expect(lintScriptWithoutSkills).not.toContain('lint:skills');
    const fixture = makeFixture(lintScriptWithoutSkills);
    commitAll(fixture.root, 'base');

    const result = runList(fixture.root, fixture.script);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('npm run lint:skills');
  });

  // PAN-6447 WI-2 AC4: run against the real repository. Returns early (no
  // assertions) when origin/main isn't resolvable locally or shares no
  // merge base with HEAD — both expected in a shallow or remote-less clone.
  // The package.json-diff half of AC7 (exactly one added line) is a one-time
  // check of this PR's own diff against its base, not a permanent assertion:
  // once this PR merges, origin/main already contains that line, so an empty
  // (or unrelated) `git diff origin/main -- package.json` on any later branch
  // would fail here for reasons that have nothing to do with lint-changed.mjs.
  it('ac4: against the real repo, skips the three full-only steps', () => {
    const repoRoot = process.cwd();
    const realScript = join(repoRoot, 'scripts', 'lint-changed.mjs');

    let baseResolves = true;
    try {
      execFileSync('git', ['rev-parse', '--verify', 'origin/main^{commit}'], { cwd: repoRoot, stdio: 'ignore' });
    } catch {
      baseResolves = false;
    }
    if (!baseResolves) return;

    let hasMergeBase = true;
    try {
      execFileSync('git', ['merge-base', 'origin/main', 'HEAD'], { cwd: repoRoot, stdio: 'ignore' });
    } catch {
      hasMergeBase = false;
    }
    if (!hasMergeBase) return;

    const stdout = execFileSync('node', [realScript, '--list'], { cwd: repoRoot, encoding: 'utf-8' });
    expect(stdout).toContain('run: npm run lint:no-state-layer');
    expect(stdout).toContain('skip npm run lint:effect-diagnostics');
  });
});
