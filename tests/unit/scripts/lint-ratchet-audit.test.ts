import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT_SOURCE = new URL('../../../scripts/lint-ratchet-audit.sh', import.meta.url);

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTempRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'lint-ratchet-audit-'));
  roots.push(root);
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  return root;
}

function installScript(root: string): string {
  const scriptDest = join(root, 'scripts', 'lint-ratchet-audit.sh');
  const src = readFileSync(SCRIPT_SOURCE, 'utf-8');
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(scriptDest, src, { mode: 0o755 });
  return scriptDest;
}

function writeFileSizeAllowlist(root: string, entries: Array<[number, string]>): void {
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(
    join(root, 'scripts', 'file-size-allowlist.txt'),
    entries.map(([lines, path]) => `${lines} ${path} # PAN-3116`).join('\n') + '\n',
  );
}

function writeEslintAllowlist(root: string, paths: string[]): void {
  writeFileSync(join(root, 'eslint-any-allowlist.json'), `${JSON.stringify(paths, null, 2)}\n`);
}

function writeCircularBaseline(root: string, cycles: string[]): void {
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'circular-deps-baseline.txt'), `${cycles.join('\n')}\n`);
}

function writeEffectDiagnosticsBaseline(root: string, findings: string[], header = '# Effect diagnostics baseline'): void {
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(
    join(root, 'scripts', 'effect-diagnostics-baseline.txt'),
    `${header}\n# Findings ending in effect(<ruleName>)\n${findings.join('\n')}\n`,
  );
}

function writeEffectFacadesBaseline(root: string, rows: string[]): void {
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(
    join(root, 'scripts', 'effect-facades-baseline.txt'),
    `# Effect façade ratchet baseline (PAN-3958).\n# Lower with --update\n${rows.join('\n')}\n`,
  );
}

function writeHarnessBranchesBaseline(root: string, rows: string[]): void {
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(
    join(root, 'scripts', 'harness-branches-baseline.txt'),
    `# Harness-name branch ratchet baseline (PAN-4562).\n# Lower with --update\n${rows.join('\n')}\n`,
  );
}

function writeCountPathBaseline(root: string, file: string, rows: string[]): void {
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts', file), `# Ratchet baseline (PAN-4561).\n# Lower with --update\n${rows.join('\n')}\n`);
}

function writeCompilerAllowlist(root: string, paths: string[]): void {
  writeFileSync(join(root, 'eslint-react-compiler-allowlist.json'), `${JSON.stringify(paths, null, 2)}\n`);
}

function commitAll(root: string, message: string): string {
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['commit', '-m', message, '--quiet'], { cwd: root });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf-8' }).trim();
}

function setupRepo(): string {
  const root = makeTempRepo();
  installScript(root);
  writeFileSizeAllowlist(root, [[1200, 'src/base.ts']]);
  writeEslintAllowlist(root, ['src/legacy.ts']);
  commitAll(root, 'initial PAN-0000');
  return root;
}

function runAudit(root: string, args: string[] = []): { ok: boolean; output: string } {
  const script = join(root, 'scripts', 'lint-ratchet-audit.sh');
  try {
    const output = execFileSync('bash', [script, ...args], { cwd: root, encoding: 'utf-8' });
    return { ok: true, output };
  } catch (err: any) {
    return {
      ok: false,
      output: [err.stdout ?? '', err.stderr ?? ''].join('\n'),
    };
  }
}

describe('lint-ratchet-audit.sh', () => {
  it('passes a file-size allowlist raise because the row carries its own issue ref', () => {
    const root = setupRepo();
    writeFileSizeAllowlist(root, [[1300, 'src/base.ts']]);
    commitAll(root, 'raise file-size allowance');

    const result = runAudit(root, ['--range', 'HEAD~1..HEAD']);

    expect(result.ok).toBe(true);
    expect(result.output).toContain('ratchet audit passed');
  });

  it('also passes when a file-size allowlist raise commit carries an issue ref', () => {
    const root = setupRepo();
    writeFileSizeAllowlist(root, [[1300, 'src/base.ts']]);
    commitAll(root, 'raise file-size allowance PAN-123');

    const result = runAudit(root, ['--range', 'HEAD~1..HEAD']);

    expect(result.ok).toBe(true);
    expect(result.output).toContain('ratchet audit passed');
  });

  it('fails or passes allowlist additions based on whether the commit has an issue ref', () => {
    const refLessRoot = setupRepo();
    writeEslintAllowlist(refLessRoot, ['src/legacy.ts', 'src/new-any.ts']);
    const badCommit = commitAll(refLessRoot, 'add any allowlist');

    const refLess = runAudit(refLessRoot, ['--range', 'HEAD~1..HEAD']);

    expect(refLess.ok).toBe(false);
    expect(refLess.output).toContain(badCommit.slice(0, 12));
    expect(refLess.output).toContain('allowlist added: src/new-any.ts');

    const refRoot = setupRepo();
    writeEslintAllowlist(refRoot, ['src/legacy.ts', 'src/new-any.ts']);
    commitAll(refRoot, 'add any allowlist #456');

    const withRef = runAudit(refRoot, ['--range', 'HEAD~1..HEAD']);

    expect(withRef.ok).toBe(true);
    expect(withRef.output).toContain('ratchet audit passed');
  });

  it('accepts an issue ref on the first line of a large squash-merge body', () => {
    const root = setupRepo();
    writeEslintAllowlist(root, ['src/legacy.ts', 'src/new-any.ts']);
    commitAll(root, `PAN-4280 (#4287)\n\n${'* chore: squashed commit line\n'.repeat(3000)}`);

    const result = runAudit(root);

    expect(result.ok).toBe(true);
    expect(result.output).toContain('ratchet audit passed');
  });

  it('passes range mode for file-size allowlist lowerings and ESLint allowlist removals without issue refs', () => {
    const root = setupRepo();
    writeFileSizeAllowlist(root, [[1100, 'src/base.ts']]);
    writeEslintAllowlist(root, []);
    commitAll(root, 'lower ratchets');

    const result = runAudit(root, ['--range', 'HEAD~1..HEAD']);

    expect(result.ok).toBe(true);
    expect(result.output).toContain('ratchet audit passed');
  });

  it('ignores malformed conflict-marker rows in the file-size allowlist', () => {
    const root = setupRepo();
    writeFileSync(
      join(root, 'scripts', 'file-size-allowlist.txt'),
      '1200 src/base.ts # PAN-3116\n<<<<<<< HEAD\n=======\n>>>>>>> feature/slot\n',
    );
    commitAll(root, 'accidental conflict markers');

    const result = runAudit(root, ['--range', 'HEAD~1..HEAD']);

    expect(result.ok).toBe(true);
    expect(result.output).toContain('ratchet audit passed');
  });

  it('last-commit mode ignores file-size raises even when newer unrelated commits exist', () => {
    const root = setupRepo();
    writeFileSizeAllowlist(root, [[1300, 'src/base.ts']]);
    commitAll(root, 'raise file-size allowance');
    writeFileSync(join(root, 'README.md'), 'unrelated\n');
    commitAll(root, 'unrelated change');

    const result = runAudit(root);

    expect(result.ok).toBe(true);
    expect(result.output).toContain('ratchet audit passed');
  });

  it('warns and passes when a root commit touches a ratchet file', () => {
    const root = makeTempRepo();
    installScript(root);
    writeFileSizeAllowlist(root, [[1200, 'src/base.ts']]);
    writeEslintAllowlist(root, ['src/legacy.ts']);
    const rootCommit = commitAll(root, 'root ratchet');

    const result = runAudit(root, ['--range', rootCommit]);

    expect(result.ok).toBe(true);
    expect(result.output).toContain(`cannot see parent of ${rootCommit.slice(0, 12)}`);
    expect(result.output).toContain('ratchet audit passed');
  });

  it('passes when circular baseline entries only follow source-file renames', () => {
    const root = setupRepo();
    const oldDir = join(root, 'src', 'lib', 'vbrief');
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(join(oldDir, 'io.ts'), 'export const io = true;\n');
    writeFileSync(join(oldDir, 'vbrief-index.ts'), 'export const index = true;\n');
    writeCircularBaseline(root, [
      'src/lib/pan-dir/specs.ts > src/lib/vbrief/io.ts',
      'src/lib/pan-dir/specs.ts > src/lib/vbrief/vbrief-index.ts > src/lib/vbrief/io.ts',
    ]);
    commitAll(root, 'add existing cycles PAN-1');

    mkdirSync(join(root, 'src', 'lib', 'xbrief'), { recursive: true });
    execFileSync('git', ['mv', 'src/lib/vbrief/io.ts', 'src/lib/xbrief/io.ts'], { cwd: root });
    execFileSync(
      'git',
      ['mv', 'src/lib/vbrief/vbrief-index.ts', 'src/lib/xbrief/xbrief-index.ts'],
      { cwd: root },
    );
    commitAll(root, 'rename module PAN-2');

    writeCircularBaseline(root, [
      'src/lib/pan-dir/specs.ts > src/lib/xbrief/io.ts',
      'src/lib/pan-dir/specs.ts > src/lib/xbrief/xbrief-index.ts > src/lib/xbrief/io.ts',
    ]);
    commitAll(root, 'update cycle paths');

    const result = runAudit(root, ['--range', 'HEAD~1..HEAD']);

    expect(result.ok).toBe(true);
    expect(result.output).toContain('ratchet audit passed');
  });

  it('rejects replacing a removed circular baseline entry with an unrelated cycle', () => {
    const root = setupRepo();
    writeCircularBaseline(root, ['src/old.ts > src/shared.ts']);
    commitAll(root, 'add existing cycle PAN-1');

    writeCircularBaseline(root, ['src/unrelated.ts > src/shared.ts']);
    const commit = commitAll(root, 'swap cycle');

    const result = runAudit(root, ['--range', 'HEAD~1..HEAD']);

    expect(result.ok).toBe(false);
    expect(result.output).toContain(commit.slice(0, 12));
    expect(result.output).toContain('circular baseline added: src/unrelated.ts > src/shared.ts');
  });

  it('rejects a genuinely new circular baseline entry without an issue reference', () => {
    const root = setupRepo();
    writeCircularBaseline(root, ['src/existing.ts > src/shared.ts']);
    commitAll(root, 'add existing cycle PAN-1');

    writeCircularBaseline(root, [
      'src/existing.ts > src/shared.ts',
      'src/new.ts > src/shared.ts',
    ]);
    const commit = commitAll(root, 'add new cycle');

    const result = runAudit(root, ['--range', 'HEAD~1..HEAD']);

    expect(result.ok).toBe(false);
    expect(result.output).toContain(commit.slice(0, 12));
    expect(result.output).toContain('circular baseline added: src/new.ts > src/shared.ts');
  });

  it('rejects an Effect diagnostics baseline increase without an issue reference', () => {
    const root = setupRepo();
    writeEffectDiagnosticsBaseline(root, ['src/known.ts: error TS3: known    effect(floatingEffect)']);
    commitAll(root, 'seed Effect diagnostics PAN-1');
    writeEffectDiagnosticsBaseline(root, [
      'src/known.ts: error TS3: known    effect(floatingEffect)',
      'src/new.ts: error TS3: new    effect(floatingEffect)',
    ]);
    const commit = commitAll(root, 'add Effect diagnostics finding');

    const result = runAudit(root, ['--range', 'HEAD~1..HEAD']);

    expect(result.ok).toBe(false);
    expect(result.output).toContain(commit.slice(0, 12));
    expect(result.output).toContain('effect diagnostics baseline added: src/new.ts: error TS3: new');
  });

  it('allows an Effect diagnostics baseline increase with an issue reference', () => {
    const root = setupRepo();
    writeEffectDiagnosticsBaseline(root, ['src/known.ts: error TS3: known    effect(floatingEffect)']);
    commitAll(root, 'seed Effect diagnostics PAN-1');
    writeEffectDiagnosticsBaseline(root, [
      'src/known.ts: error TS3: known    effect(floatingEffect)',
      'src/new.ts: error TS3: new    effect(floatingEffect)',
    ]);
    commitAll(root, 'add Effect diagnostics finding PAN-3568');

    const result = runAudit(root, ['--range', 'HEAD~1..HEAD']);

    expect(result.ok).toBe(true);
    expect(result.output).toContain('ratchet audit passed');
  });

  it('allows an Effect diagnostics baseline shrinking without an issue reference', () => {
    const root = setupRepo();
    writeEffectDiagnosticsBaseline(root, [
      'src/known.ts: error TS3: known    effect(floatingEffect)',
      'src/removed.ts: error TS3: removed    effect(floatingEffect)',
    ]);
    commitAll(root, 'seed Effect diagnostics PAN-1');
    writeEffectDiagnosticsBaseline(root, ['src/known.ts: error TS3: known    effect(floatingEffect)']);
    commitAll(root, 'remove resolved Effect finding');

    const result = runAudit(root, ['--range', 'HEAD~1..HEAD']);

    expect(result.ok).toBe(true);
    expect(result.output).toContain('ratchet audit passed');
  });

  it('allows initial Effect diagnostics baseline creation without an issue reference', () => {
    const root = setupRepo();
    writeEffectDiagnosticsBaseline(root, ['src/known.ts: error TS3: known    effect(floatingEffect)']);
    commitAll(root, 'initialize Effect diagnostics baseline');

    const result = runAudit(root, ['--range', 'HEAD~1..HEAD']);

    expect(result.ok).toBe(true);
    expect(result.output).toContain('ratchet audit passed');
  });

  it('ignores Effect diagnostics baseline header-only edits', () => {
    const root = setupRepo();
    writeEffectDiagnosticsBaseline(
      root,
      ['src/known.ts: error TS3: known    effect(floatingEffect)'],
      '# Original Effect diagnostics baseline header',
    );
    commitAll(root, 'seed Effect diagnostics PAN-1');
    writeEffectDiagnosticsBaseline(
      root,
      ['src/known.ts: error TS3: known    effect(floatingEffect)'],
      '# Updated Effect diagnostics baseline header',
    );
    commitAll(root, 'clarify baseline header');

    const result = runAudit(root, ['--range', 'HEAD~1..HEAD']);

    expect(result.ok).toBe(true);
    expect(result.output).toContain('ratchet audit passed');
  });

  it('requires an issue reference to raise an Effect façade baseline row (PAN-3958)', () => {
    const seed = ['A 2 src/lib/x.ts', 'B 1 src/lib/y.ts'];
    const raised = ['A 3 src/lib/x.ts', 'B 1 src/lib/y.ts', 'C 1 src/lib/z.ts'];

    const refLessRoot = setupRepo();
    writeEffectFacadesBaseline(refLessRoot, seed);
    commitAll(refLessRoot, 'initialize Effect façade baseline');
    writeEffectFacadesBaseline(refLessRoot, raised);
    const commit = commitAll(refLessRoot, 'raise façade row');
    const refLess = runAudit(refLessRoot, ['--range', 'HEAD~1..HEAD']);

    expect(refLess.ok).toBe(false);
    expect(refLess.output).toContain(commit.slice(0, 12));
    expect(refLess.output).toContain('effect facades baseline increased: A 3 src/lib/x.ts');
    expect(refLess.output).toContain('effect facades baseline increased: C 1 src/lib/z.ts');
    expect(refLess.output).not.toContain('increased: B 1');

    const refRoot = setupRepo();
    writeEffectFacadesBaseline(refRoot, seed);
    commitAll(refRoot, 'initialize Effect façade baseline');
    writeEffectFacadesBaseline(refRoot, raised);
    commitAll(refRoot, 'raise façade row PAN-1234');

    expect(runAudit(refRoot, ['--range', 'HEAD~1..HEAD']).ok).toBe(true);
  });

  it('allows lowering an Effect façade baseline row without an issue reference', () => {
    const root = setupRepo();
    writeEffectFacadesBaseline(root, ['A 11 src/lib/x.ts', 'B 2 src/lib/y.ts']);
    commitAll(root, 'initialize Effect façade baseline');
    writeEffectFacadesBaseline(root, ['A 10 src/lib/x.ts']);
    commitAll(root, 'delete dead façades');

    const result = runAudit(root, ['--range', 'HEAD~1..HEAD']);

    expect(result.ok).toBe(true);
    expect(result.output).toContain('ratchet audit passed');
  });

  it('does not attribute already-main ratchet additions to a local merge commit', () => {
    const root = setupRepo();
    execFileSync('git', ['checkout', '-b', 'feature'], { cwd: root });
    writeFileSync(join(root, 'README.md'), 'feature work\n');
    commitAll(root, 'feature work');

    execFileSync('git', ['checkout', 'master'], { cwd: root });
    writeEslintAllowlist(root, ['src/legacy.ts', 'src/main-added.ts']);
    const mainTip = commitAll(root, 'main adds allowlist');

    execFileSync('git', ['checkout', 'feature'], { cwd: root });
    execFileSync('git', ['merge', '--no-ff', 'master', '-m', 'merge main'], { cwd: root });

    const result = runAudit(root, ['--range', `${mainTip}..HEAD`]);

    expect(result.ok).toBe(true);
    expect(result.output).toContain('ratchet audit passed');
  });

  it('requires an issue reference to raise or add a harness-branch baseline row, and lowers freely', () => {
    const seed = ['3 src/lib/a.ts', '2 src/lib/b.ts'];
    const refLess = setupRepo();
    writeHarnessBranchesBaseline(refLess, seed);
    commitAll(refLess, 'initialize harness-branch baseline');
    writeHarnessBranchesBaseline(refLess, ['4 src/lib/a.ts', '1 src/lib/b.ts', '1 src/lib/c.ts']);
    commitAll(refLess, 'raise harness-branch rows');

    const failed = runAudit(refLess, ['--range', 'HEAD~1..HEAD']);
    expect(failed.ok).toBe(false);
    expect(failed.output).toContain('harness branches baseline increased: 4 src/lib/a.ts');
    expect(failed.output).toContain('harness branches baseline increased: 1 src/lib/c.ts');
    expect(failed.output).not.toContain('increased: 1 src/lib/b.ts');

    const lowered = setupRepo();
    writeHarnessBranchesBaseline(lowered, seed);
    commitAll(lowered, 'initialize harness-branch baseline');
    writeHarnessBranchesBaseline(lowered, ['1 src/lib/a.ts']);
    commitAll(lowered, 'lower harness-branch rows');

    expect(runAudit(lowered, ['--range', 'HEAD~1..HEAD']).ok).toBe(true);
  });

  for (const [file, label] of [
    ['react-compiler-skip-baseline.txt', 'react-compiler skip baseline'],
    ['manual-memo-baseline.txt', 'manual-memo baseline'],
    ['tmux-session-exists-baseline.txt', 'tmux sessionExists baseline'],
    ['test-wall-clock-baseline.txt', 'test wall-clock baseline'],
  ] as const) {
    it(`requires an issue reference to raise or add a ${label} row, and lowers freely (PAN-4561)`, () => {
      const seed = ['3 src/a.tsx', '2 src/b.tsx'];
      const raised = ['4 src/a.tsx', '2 src/b.tsx', '1 src/c.tsx'];

      const refLess = setupRepo();
      writeCountPathBaseline(refLess, file, seed);
      commitAll(refLess, `initialize ${label}`);
      writeCountPathBaseline(refLess, file, raised);
      const commit = commitAll(refLess, `raise ${label} rows`);
      const failed = runAudit(refLess, ['--range', 'HEAD~1..HEAD']);
      expect(failed.ok).toBe(false);
      expect(failed.output).toContain(commit.slice(0, 12));
      expect(failed.output).toContain(`${label} increased: 4 src/a.tsx`);
      expect(failed.output).toContain(`${label} increased: 1 src/c.tsx`);
      expect(failed.output).not.toContain('increased: 2 src/b.tsx');

      const withRef = setupRepo();
      writeCountPathBaseline(withRef, file, seed);
      commitAll(withRef, `initialize ${label}`);
      writeCountPathBaseline(withRef, file, raised);
      commitAll(withRef, `raise ${label} rows PAN-1`);
      expect(runAudit(withRef, ['--range', 'HEAD~1..HEAD']).ok).toBe(true);

      const lowered = setupRepo();
      writeCountPathBaseline(lowered, file, seed);
      commitAll(lowered, `initialize ${label}`);
      writeCountPathBaseline(lowered, file, ['1 src/a.tsx']);
      commitAll(lowered, `lower ${label} rows`);
      expect(runAudit(lowered, ['--range', 'HEAD~1..HEAD']).ok).toBe(true);
    });
  }

  it('treats the first test wall-clock baseline commit as an initialization, not an increase (PAN-6580)', () => {
    const root = setupRepo();
    writeCountPathBaseline(root, 'test-wall-clock-baseline.txt', ['3 tests/unit/a.test.ts']);
    commitAll(root, 'initialize test wall-clock baseline');
    const result = runAudit(root, ['--range', 'HEAD~1..HEAD']);
    expect(result.ok).toBe(true);
  });

  it('requires an issue reference to add a React Compiler lint allowlist path, and removes freely (PAN-4561)', () => {
    const refLess = setupRepo();
    writeCompilerAllowlist(refLess, ['src/a.tsx', 'src/b.tsx']);
    commitAll(refLess, 'initialize compiler allowlist');
    writeCompilerAllowlist(refLess, ['src/a.tsx', 'src/b.tsx', 'src/c.tsx']);
    const commit = commitAll(refLess, 'allowlist c');
    const failed = runAudit(refLess, ['--range', 'HEAD~1..HEAD']);
    expect(failed.ok).toBe(false);
    expect(failed.output).toContain(commit.slice(0, 12));
    expect(failed.output).toContain('react-compiler allowlist added: src/c.tsx');

    const withRef = setupRepo();
    writeCompilerAllowlist(withRef, ['src/a.tsx']);
    commitAll(withRef, 'initialize compiler allowlist');
    writeCompilerAllowlist(withRef, ['src/a.tsx', 'src/c.tsx']);
    commitAll(withRef, 'allowlist c PAN-1');
    expect(runAudit(withRef, ['--range', 'HEAD~1..HEAD']).ok).toBe(true);

    const removed = setupRepo();
    writeCompilerAllowlist(removed, ['src/a.tsx', 'src/b.tsx']);
    commitAll(removed, 'initialize compiler allowlist');
    writeCompilerAllowlist(removed, ['src/a.tsx']);
    commitAll(removed, 'fix b');
    expect(runAudit(removed, ['--range', 'HEAD~1..HEAD']).ok).toBe(true);
  });

  it('requires an issue reference to add an a11y lint allowlist path, and removes freely (PAN-7927)', () => {
    const auditSecondVersion = (paths: string[], message: string) => {
      const root = setupRepo();
      const write = (value: string[]) =>
        writeFileSync(join(root, 'eslint-a11y-allowlist.json'), `${JSON.stringify(value, null, 2)}\n`);
      write(['src/a.tsx', 'src/b.tsx']);
      commitAll(root, 'initialize a11y allowlist');
      write(paths);
      commitAll(root, message);
      return runAudit(root, ['--range', 'HEAD~1..HEAD']);
    };

    const refLess = auditSecondVersion(['src/a.tsx', 'src/b.tsx', 'src/c.tsx'], 'allowlist c');
    expect(refLess.ok).toBe(false);
    expect(refLess.output).toContain('a11y allowlist added: src/c.tsx');
    expect(auditSecondVersion(['src/a.tsx', 'src/b.tsx', 'src/c.tsx'], 'allowlist c PAN-1').ok).toBe(true);
    expect(auditSecondVersion(['src/a.tsx'], 'fix b').ok).toBe(true);
  });

  it('treats the first React Compiler lint allowlist as an initialization (PAN-4561)', () => {
    const root = setupRepo();
    writeCompilerAllowlist(root, ['src/a.tsx', 'src/b.tsx']);
    commitAll(root, 'create compiler allowlist');

    const result = runAudit(root, ['--range', 'HEAD~1..HEAD']);

    expect(result.ok).toBe(true);
    expect(result.output).toContain('ratchet audit passed');
  });

  it.each([
    ['GitHub start ceiling', 'github-start-ceilings.txt'],
    ['GitHub event ceiling', 'github-event-ceilings.txt'],
  ])('refuses to raise or add a %s, also with an issue reference, and lowers freely (PAN-7438, PAN-7501)', (label, FILE) => {
    const withRows = (rows: string[], message: string) => {
      const root = setupRepo();
      writeCountPathBaseline(root, FILE, ['5 quiet/close-out', '9 changed/close-out']);
      commitAll(root, 'chore: first ceilings');
      expect(runAudit(root, ['--range', 'HEAD~1..HEAD']).ok).toBe(true);
      writeCountPathBaseline(root, FILE, rows);
      commitAll(root, message);
      return runAudit(root, ['--range', 'HEAD~1..HEAD']);
    };
    const raised = withRows(['6 quiet/close-out', '9 changed/close-out'], 'feat: ask more (PAN-7438, #1)');
    expect(raised.ok).toBe(false);
    expect(raised.output).toContain('raises a locked ratchet');
    expect(raised.output).toContain(`${label} increased: 6 quiet/close-out`);
    const added = withRows(['5 quiet/close-out', '9 changed/close-out', '1 quiet/merge'], 'feat: a new caller PAN-7438');
    expect(added.ok).toBe(false);
    expect(added.output).toContain(`${label} increased: 1 quiet/merge`);
    expect(withRows(['4 quiet/close-out'], 'perf: ask less').ok).toBe(true);
  });
});
