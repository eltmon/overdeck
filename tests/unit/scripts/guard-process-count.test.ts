import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Each case starts real processes, which is slow on a loaded CI runner.
vi.setConfig({ testTimeout: 30_000 });

// PAN-7178: every agent runs these guards for every item. A guard that starts a
// program per file made one lint start 23,000 processes, so each guard must
// start the same number of programs for 40 files as for 5.
const REPO_SCRIPTS = fileURLToPath(new URL('../../../scripts/', import.meta.url));
const COUNTED = ['awk', 'cat', 'git', 'grep', 'head', 'node', 'perl', 'rg', 'sed', 'sort', 'tr', 'wc'];
const READ = 'read' + 'FileSync';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** Puts a wrapper for each counted program first on PATH; each start appends one line. */
function countingPath(root: string): { path: string; starts: () => number } {
  const bin = join(root, 'counting-bin');
  const log = join(root, 'starts.log');
  mkdirSync(bin);
  for (const name of COUNTED) {
    const real = spawnSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf-8' }).stdout.trim();
    if (!real) continue;
    writeFileSync(join(bin, name), `#!/bin/sh\necho ${name} >> '${log}'\nexec '${real}' "$@"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return {
    path: `${bin}:${process.env.PATH}`,
    starts: () => (existsSync(log) ? readFileSync(log, 'utf-8').split('\n').filter(Boolean).length : 0),
  };
}

function startsFor(guard: { script: string; args?: string[]; files: (index: number) => Record<string, string>; setup?: (root: string, count: number) => void }, count: number): number {
  const root = mkdtempSync(join(tmpdir(), 'guard-process-count-'));
  roots.push(root);
  mkdirSync(join(root, 'scripts'));
  copyFileSync(join(REPO_SCRIPTS, guard.script), join(root, 'scripts', guard.script));
  for (let index = 0; index < count; index += 1) {
    for (const [path, content] of Object.entries(guard.files(index))) write(root, path, content);
  }
  guard.setup?.(root, count);
  for (const args of [
    ['init', '-q'],
    ['add', '-A'],
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'base'],
  ]) execFileSync('git', args, { cwd: root });

  const counter = countingPath(root);
  const result = spawnSync('bash', [join('scripts', guard.script), ...(guard.args ?? [])], {
    cwd: root,
    encoding: 'utf-8',
    env: { ...process.env, PATH: counter.path, FILE_SIZE_BASE_REF: 'HEAD' },
  });
  expect(`${result.stdout}${result.stderr}`).toMatch(/passed|OK/);
  expect(result.status).toBe(0);
  return counter.starts();
}

const rows = (count: number, row: (index: number) => string) =>
  `${Array.from({ length: count }, (_, index) => row(index)).join('\n')}\n`;

describe('guards start a fixed number of programs, whatever the number of files', () => {
  const FRONTEND = 'src/dashboard/frontend/src';
  const fileSize = {
    script: 'lint-file-size.sh',
    files: (index: number) => ({ [`src/f${index}.ts`]: 'x\n' }),
    setup: (root: string) => write(root, 'scripts/file-size-allowlist.txt', '1200 src/f0.ts # PAN-7178\n'),
  };
  const guards = [
    {
      name: 'source introspection',
      script: 'lint-source-introspection.sh',
      files: (index: number) => ({ [`tests/t${index}.test.ts`]: `${READ}('a.ts');\n` }),
      setup: (root: string, count: number) =>
        write(root, 'scripts/source-introspection-baseline.txt', rows(count, (index) => `1 tests/t${index}.test.ts`)),
    },
    { name: 'file size', ...fileSize },
    { name: 'file size at a commit', ...fileSize, args: ['--at', 'HEAD'] },
    {
      name: 'manual memo',
      script: 'lint-manual-memo.sh',
      files: (index: number) => ({ [`${FRONTEND}/f${index}.tsx`]: 'const a = useMemo(() => 1, []);\n' }),
      setup: (root: string, count: number) =>
        write(root, 'scripts/manual-memo-baseline.txt', rows(count, (index) => `1 ${FRONTEND}/f${index}.tsx`)),
    },
    {
      name: 'harness branches',
      script: 'lint-harness-branches.sh',
      files: (index: number) => ({ [`src/f${index}.ts`]: "if (harness === 'codex') run();\n" }),
      setup: (root: string, count: number) =>
        write(root, 'scripts/harness-branches-baseline.txt', rows(count, (index) => `1 src/f${index}.ts`)),
    },
    {
      name: 'upstream ports',
      script: 'upstream-port-diff.sh',
      args: ['--check'],
      files: (index: number) => ({
        [`src/f${index}.ts`]:
          '// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)\n// upstream: src/a.ts @ abcdef1\n',
      }),
      setup: (root: string, count: number) =>
        write(root, 'scripts/upstream-ports.json', JSON.stringify(Array.from({ length: count }, (_, index) => (
          { local: `src/f${index}.ts`, upstream: 'orca', path: 'src/a.ts', commit: 'abcdef1' }
        )))),
    },
  ];

  it.each(guards)('$name', (guard) => {
    const few = startsFor(guard, 5);
    const many = startsFor(guard, 40);

    expect(few).toBeGreaterThan(0);
    expect(many).toBe(few);
  });
});
