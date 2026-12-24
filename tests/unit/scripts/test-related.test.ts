/**
 * `scripts/test-related.mjs` against a real git repo and the real Vitest (PAN-7337).
 *
 * The import data it reads (`transformRequest().deps`) is not a documented
 * interface, so these cases are what notices a Vitest upgrade that drops it.
 */
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SCRIPTS = ['scripts/test-related.mjs', 'scripts/lib/related-tests.mjs', 'scripts/lib/test-import-graph.mjs', 'src/lib/work/passed-checks.ts'];
const CASE = { timeout: 30_000 };

const FIXTURE_FILES: Record<string, string> = {
  'package.json': '{ "type": "module" }\n',
  '.gitignore': 'node_modules\n.cache\n',
  // cacheDir inside the fixture: node_modules is a link to the repo's own.
  'vitest.config.ts': [
    "import { defineConfig } from 'vitest/config';",
    'export default defineConfig({',
    "  cacheDir: '.cache',",
    "  test: { globals: true, include: ['tests/**/*.test.ts'] },",
    '});',
    '',
  ].join('\n'),
  'src/a.ts': 'export const a = 1;\n',
  'src/b.ts': "import { a } from './a.js';\nexport const b = a + 1;\n",
  'src/c.ts': 'export const c = 3;\n',
  'tests/a.test.ts': "import { a } from '../src/a.js';\nit('a', () => { expect(a).toBe(1); });\n",
  'tests/uses-b.test.ts': "import { b } from '../src/b.js';\nit('b', () => { expect(b).toBe(2); });\n",
  'tests/c.test.ts': "import { c } from '../src/c.js';\nit('c', () => { expect(c).toBe(3); });\n",
};

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

interface ScriptRun {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

async function runScript(root: string, base: string, ...args: string[]): Promise<ScriptRun> {
  // The nested run must behave like a standalone one, not a worker of this run.
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith('VITEST') || name === 'NODE_OPTIONS' || name === 'GITHUB_ACTIONS') continue;
    env[name] = value;
  }
  env['TEST_RELATED_BASE'] = base;
  const child = spawn(process.execPath, [join(root, 'scripts', 'test-related.mjs'), ...args], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout!.on('data', (chunk) => out.push(chunk));
  child.stderr!.on('data', (chunk) => err.push(chunk));
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  return {
    exitCode,
    stdout: stripVTControlCharacters(Buffer.concat(out).toString('utf8')),
    stderr: stripVTControlCharacters(Buffer.concat(err).toString('utf8')),
  };
}

const selectedFiles = (stdout: string) => stdout.split('\n').filter((line) => line.startsWith('tests/')).sort();

describe('npm run test:related (PAN-7337)', () => {
  let root: string;
  let firstCommit: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'test-related-fixture-')));
    for (const script of SCRIPTS) cpSync(join(repoRoot, script), join(root, script));
    symlinkSync(join(repoRoot, 'node_modules'), join(root, 'node_modules'), 'dir');
    write(root, FIXTURE_FILES);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test User');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'first');
    firstCommit = git(root, 'rev-parse', 'HEAD');
  }, 30_000);

  afterEach(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('--list names the tests that import the changed file and runs none', CASE, async () => {
    write(root, { 'src/a.ts': 'export const a = 1; // changed\n' });

    const { exitCode, stdout } = await runScript(root, firstCommit, '--list');

    expect(exitCode).toBe(0);
    expect(stdout).toContain('test-related: root: 2 of 2 related test files (0 changed)');
    expect(selectedFiles(stdout)).toEqual(['tests/a.test.ts', 'tests/uses-b.test.ts']);
    expect(stdout).not.toContain('Test Files');
  });

  it('--list names the tests that import a renamed file under its old name', CASE, async () => {
    renameSync(join(root, 'src/a.ts'), join(root, 'src/renamed.ts'));
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'rename');

    const { exitCode, stdout } = await runScript(root, firstCommit, '--list');

    expect(exitCode).toBe(0);
    expect(selectedFiles(stdout)).toEqual(['tests/a.test.ts', 'tests/uses-b.test.ts']);
  });

  it('exits 1 and ends with each red file, its first error and a Rerun command', CASE, async () => {
    // a.test.ts fails on an assertion, broken.test.ts already while it is collected.
    write(root, {
      'src/a.ts': 'export const a = 7;\n',
      'tests/broken.test.ts': "import '../src/gone.js';\nit('never', () => {});\n",
    });

    const { exitCode, stderr } = await runScript(root, firstCommit);

    expect(exitCode).toBe(1);
    const block = stderr.slice(stderr.indexOf('test-related: 3 test files failed:')).trimEnd().split('\n');
    expect(block[0]).toBe('test-related: 3 test files failed:');
    const errorUnder = (file: string) => block[block.indexOf(`  ${file}`) + 1];
    expect(errorUnder('tests/a.test.ts')).toContain('expected 7 to be 1');
    expect(errorUnder('tests/uses-b.test.ts')).toContain('expected 8 to be 2');
    expect(errorUnder('tests/broken.test.ts')).toContain('../src/gone.js');
    expect(block.at(-1)).toMatch(/^Rerun: npx vitest run --configLoader runner .*tests\/a\.test\.ts/);
  });

  describe('the record of a green run (PAN-7390)', () => {
    const record = () => join(root, '.overdeck', 'passed-checks.json');

    /** A branch with one change to `src/a.ts`, committed, on top of `origin/main`. */
    function commitChange(a: number): void {
      mkdirSync(join(root, '.overdeck'));
      git(root, 'update-ref', 'refs/remotes/origin/main', firstCommit);
      write(root, { 'src/a.ts': `export const a = ${a}; // changed\n` });
      git(root, 'commit', '-q', '-am', 'change');
    }

    it('names the command, the tree and the merge base', CASE, async () => {
      commitChange(1);

      expect(await runScript(root, 'origin/main')).toMatchObject({ exitCode: 0 });

      expect(JSON.parse(readFileSync(record(), 'utf8'))).toEqual({
        tree: git(root, 'rev-parse', 'HEAD^{tree}'),
        base: firstCommit,
        passed: { 'npm run test:related': expect.stringMatching(/^\d{4}-/) },
      });
    });

    it('is not written for a red run', CASE, async () => {
      commitChange(7);
      expect(await runScript(root, 'origin/main')).toMatchObject({ exitCode: 1 });
      expect(existsSync(record())).toBe(false);
    });

    it.each([['--list', 'origin/main', ['--list']], ['another base', 'main~1', []]] as const)(
      'is not written with %s', CASE, async (_name, base, args) => {
        commitChange(1);
        expect(await runScript(root, base, ...args)).toMatchObject({ exitCode: 0 });
        expect(existsSync(record())).toBe(false);
      },
    );

    it('keeps the exit code when the module cannot load', CASE, async () => {
      commitChange(1);
      writeFileSync(join(root, 'src/lib/work/passed-checks.ts'), 'export const broken = ;\n');

      const { exitCode, stderr } = await runScript(root, 'origin/main');

      expect(exitCode).toBe(0);
      expect(stderr).toContain('test-related: this run is not recorded:');
    });
  });

  it('exits 2 when the base ref does not exist', CASE, async () => {
    const { exitCode, stderr } = await runScript(root, 'origin/nothing');

    expect(exitCode).toBe(2);
    expect(stderr).toMatch(/^test-related: git merge-base origin\/nothing HEAD failed/);
  });

  it('exits 2 when a suite has tests but Vitest reports no imports', CASE, async () => {
    rmSync(join(root, 'tests'), { recursive: true });
    write(root, { 'tests/alone.test.ts': "it('alone', () => {});\n" });

    const { exitCode, stderr } = await runScript(root, firstCommit);

    expect(exitCode).toBe(2);
    expect(stderr).toContain('test-related: root: 1 test files but Vitest reported no imports');
  });
});
