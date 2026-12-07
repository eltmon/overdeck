/**
 * PAN-6230 FR-4: check 5 of scripts/lint-overdeck-boundaries.sh fails on the
 * pre-rename product name outside src/lib/legacy-names.ts and the allowlist,
 * in tracked file contents and tracked file names. Each case runs the real
 * script and allowlist in a throwaway git repo. The word is built at runtime
 * so this file never contains it.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT_SOURCE = new URL('../../../scripts/lint-overdeck-boundaries.sh', import.meta.url);
const ALLOWLIST_SOURCE = new URL('../../../scripts/legacy-name-allowlist.txt', import.meta.url);
const WORD = ['pan', 'opticon'].join('');

const roots: string[] = [];

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'lint-legacy-name-'));
  roots.push(root);
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Legacy Name Test'], { cwd: root });
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'lint-overdeck-boundaries.sh'), readFileSync(SCRIPT_SOURCE, 'utf-8'), { mode: 0o755 });
  writeFileSync(join(root, 'scripts', 'legacy-name-allowlist.txt'), readFileSync(ALLOWLIST_SOURCE, 'utf-8'));
  writeFileSync(join(root, 'README.md'), 'Overdeck\n');
  return root;
}

function commitFile(root: string, rel: string, content: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['commit', '--quiet', '--no-verify', '-m', 'fixture'], { cwd: root });
}

function runGuard(root: string): { status: number | null; output: string } {
  const result = spawnSync('bash', [join(root, 'scripts', 'lint-overdeck-boundaries.sh')], {
    cwd: root,
    encoding: 'utf-8',
    env: { ...process.env, PAN_OVERDECK_BOUNDARY_LINT: '1' },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('legacy-name guard (PAN-6230 FR-4)', () => {
  it('fails on the word in a committed source file and names the file and line', () => {
    const root = makeRepo();
    commitFile(root, 'src/x.ts', `export const home = '~/.${WORD}';\n`);
    const { status, output } = runGuard(root);
    expect(status).toBe(1);
    expect(output).toContain('legacy-name guard');
    expect(output).toContain('src/x.ts:1:');
  });

  it('passes when the same text is only in an allowlisted historical path', () => {
    const root = makeRepo();
    commitFile(root, '.pan/drafts/x.md', `The ${WORD} rename.\n`);
    const { status, output } = runGuard(root);
    expect(status).toBe(0);
    expect(output).toContain('✓ legacy-name guard');
  });

  it('fails on a tracked file whose name contains the word outside the allowlist', () => {
    const root = makeRepo();
    commitFile(root, `docs/${WORD}-graph.txt`, 'a graph\n');
    const { status, output } = runGuard(root);
    expect(status).toBe(1);
    expect(output).toContain(`file name: docs/${WORD}-graph.txt`);
  });
});
