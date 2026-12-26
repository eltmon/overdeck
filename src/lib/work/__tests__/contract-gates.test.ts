import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { runQualityGates, QualityGateResult } from '../../cloister/validation.js';
import {
  CONTRACT_GATES_FILE,
  matchContractGates,
  parseContractGateTable,
  runContractGateCheck,
  type ContractGateRoot,
  type ContractGateRow,
} from '../contract-gates.js';

const SOURCE = 'scripts/contract-gates.json';

const execFileAsync = promisify(execFile);

describe('parseContractGateTable', () => {
  it('accepts the D-2 example table', () => {
    const row = {
      id: 'telemetry-docs',
      description: 'docs/TELEMETRY.md matches the telemetry contract',
      paths: ['packages/contracts/src/telemetry.ts', 'docs/TELEMETRY.md'],
      command: 'npx vitest run tests/unit/telemetry-docs.test.ts',
      hint: 'What to change when the check fails.',
    };
    const json = JSON.stringify({ gates: [row] });

    const result = parseContractGateTable(json, SOURCE);

    expect(result).toEqual({ ok: true, rows: [row] });
  });

  it('rejects invalid JSON', () => {
    const result = parseContractGateTable('{ not json', SOURCE);
    expect(result.ok).toBe(false);
    expect((result as { ok: false; error: string }).error).toContain(SOURCE);
  });

  it('rejects a table with no gates array', () => {
    const result = parseContractGateTable(JSON.stringify({}), SOURCE);
    expect(result.ok).toBe(false);
    expect((result as { ok: false; error: string }).error).toContain(SOURCE);
  });

  it('rejects a row with an empty paths array', () => {
    const json = JSON.stringify({
      gates: [{ id: 'x', description: 'd', paths: [], command: 'c', hint: 'h' }],
    });
    const result = parseContractGateTable(json, SOURCE);
    expect(result.ok).toBe(false);
    expect((result as { ok: false; error: string }).error).toContain(SOURCE);
  });

  it('rejects an id with uppercase letters', () => {
    const json = JSON.stringify({
      gates: [{ id: 'Bad-Id', description: 'd', paths: ['a'], command: 'c', hint: 'h' }],
    });
    const result = parseContractGateTable(json, SOURCE);
    expect(result.ok).toBe(false);
    expect((result as { ok: false; error: string }).error).toContain(SOURCE);
  });

  it('rejects a duplicate id', () => {
    const row = { id: 'dup', description: 'd', paths: ['a'], command: 'c', hint: 'h' };
    const json = JSON.stringify({ gates: [row, { ...row }] });
    const result = parseContractGateTable(json, SOURCE);
    expect(result.ok).toBe(false);
    expect((result as { ok: false; error: string }).error).toContain(SOURCE);
    expect((result as { ok: false; error: string }).error).toContain('dup');
  });

  it('ignores unknown top-level and row keys', () => {
    const json = JSON.stringify({
      $comment: 'ignored',
      gates: [
        { id: 'ok', description: 'd', paths: ['a'], command: 'c', hint: 'h', extra: 'ignored' },
      ],
    });
    const result = parseContractGateTable(json, SOURCE);
    expect(result.ok).toBe(true);
  });
});

describe('matchContractGates', () => {
  const frontendRow: ContractGateRow = {
    id: 'react-compiler-coverage',
    description: 'frontend compiler coverage',
    paths: ['src/dashboard/frontend/src/**'],
    command: 'npx tsx scripts/reactCompilerCoverage.ts --check',
    hint: 'fix it',
  };
  const cliRow: ContractGateRow = {
    id: 'slash-command-manifest',
    description: 'cli manifest drift',
    paths: ['src/cli/**'],
    command: 'bash scripts/lint-slash-commands.sh --from-source',
    hint: 'regenerate it',
  };
  const rows = [frontendRow, cliRow];

  it('matches the frontend row on files under src/dashboard/frontend/src/**', () => {
    const changedFiles = [
      'src/dashboard/frontend/src/App.tsx',
      'src/dashboard/frontend/src/components/New.tsx',
    ];
    const result = matchContractGates(rows, changedFiles);
    expect(result).toEqual([{ row: frontendRow, matched: changedFiles }]);
  });

  it('matches the cli row on files under src/cli/**', () => {
    const result = matchContractGates(rows, ['src/cli/index.ts']);
    expect(result).toEqual([{ row: cliRow, matched: ['src/cli/index.ts'] }]);
  });

  it('matches nothing for README.md', () => {
    const result = matchContractGates(rows, ['README.md']);
    expect(result).toEqual([]);
  });
});

describe('runContractGateCheck', () => {
  let repoDir: string;

  async function git(args: string[]): Promise<void> {
    await execFileAsync('git', args, { cwd: repoDir });
  }

  function writeTable(rows: Array<Pick<ContractGateRow, 'id' | 'paths'>>): void {
    mkdirSync(join(repoDir, 'scripts'), { recursive: true });
    writeFileSync(
      join(repoDir, CONTRACT_GATES_FILE),
      JSON.stringify({
        gates: rows.map((row) => ({
          id: row.id,
          description: `${row.id} description`,
          paths: row.paths,
          command: `echo ${row.id}`,
          hint: `${row.id} hint`,
        })),
      }),
    );
  }

  function roots(): ContractGateRoot[] {
    return [{ repoKey: 'r', dir: repoDir, targetBranch: 'main' }];
  }

  beforeEach(async () => {
    repoDir = mkdtempSync(join(tmpdir(), 'contract-gates-'));
    await git(['init', '-q', '-b', 'main']);
    await git(['config', 'user.email', 'test@test.local']);
    await git(['config', 'user.name', 'Test']);
    writeFileSync(join(repoDir, 'README.md'), 'init\n');
    await git(['add', '-A']);
    await git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
    await git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  });

  afterEach(() => {
    if (existsSync(repoDir)) rmSync(repoDir, { recursive: true, force: true });
  });

  async function commitContractGatesAnd(fn: () => void): Promise<void> {
    fn();
    await git(['add', '-A']);
    await git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'work']);
  }

  it("calls runGates once with the root dir, 'pre_push', { issueId, projectEnv: {} } and gates holding only the matched row (ac1)", async () => {
    mkdirSync(join(repoDir, 'a'), { recursive: true });
    await commitContractGatesAnd(() => {
      writeTable([{ id: 'r1', paths: ['a/**'] }, { id: 'r2', paths: ['b/**'] }]);
      writeFileSync(join(repoDir, 'a', 'x.ts'), 'export const x = 1;\n');
    });

    const runGates = vi.fn<typeof runQualityGates>()
      .mockResolvedValue([]);

    await runContractGateCheck(roots(), 'PAN-6299', { runGates, exit: vi.fn() as never, warn: vi.fn(), log: vi.fn() });

    expect(runGates).toHaveBeenCalledTimes(1);
    expect(runGates).toHaveBeenCalledWith(
      { r1: { command: 'echo r1', required: false } },
      repoDir,
      'pre_push',
      { issueId: 'PAN-6299', projectEnv: {} },
    );
  });

  it('includes the row id, matched path, command and hint in a failed result block (ac2)', async () => {
    mkdirSync(join(repoDir, 'a'), { recursive: true });
    await commitContractGatesAnd(() => {
      writeTable([{ id: 'r1', paths: ['a/**'] }]);
      writeFileSync(join(repoDir, 'a', 'x.ts'), 'export const x = 1;\n');
    });

    const result: QualityGateResult = { name: 'r1', passed: false, required: false, output: 'drift found', durationMs: 1 };
    const runGates = vi.fn<typeof runQualityGates>()
      .mockResolvedValue([result]);

    const lines = await runContractGateCheck(roots(), 'PAN-6299', { runGates, exit: vi.fn() as never, warn: vi.fn(), log: vi.fn() });

    expect(lines.join('\n')).toContain('r1');
    expect(lines.join('\n')).toContain('a/x.ts');
    expect(lines.join('\n')).toContain('echo r1');
    expect(lines.join('\n')).toContain('r1 hint');
    expect(lines.join('\n')).toContain('drift found');
  });

  it('returns no failures for a passed result (ac2)', async () => {
    mkdirSync(join(repoDir, 'a'), { recursive: true });
    await commitContractGatesAnd(() => {
      writeTable([{ id: 'r1', paths: ['a/**'] }]);
      writeFileSync(join(repoDir, 'a', 'x.ts'), 'export const x = 1;\n');
    });

    const result: QualityGateResult = { name: 'r1', passed: true, required: false, output: '', durationMs: 1 };
    const runGates = vi.fn<typeof runQualityGates>()
      .mockResolvedValue([result]);

    const lines = await runContractGateCheck(roots(), 'PAN-6299', { runGates, exit: vi.fn() as never, warn: vi.fn(), log: vi.fn() });

    expect(lines).toEqual([]);
  });

  describe('rows that already passed on this tree (PAN-7390)', () => {
    const log = vi.fn();

    /** Run the check with the rows in `red` failing and those in `skipped` checking nothing; returns the rows that started. */
    async function started({ red = [], skipped = [] }: { red?: string[]; skipped?: string[] } = {}): Promise<string[]> {
      const runGates = vi.fn<typeof runQualityGates>(async (gates) => Object.keys(gates).map((name) => ({
        name, passed: !red.includes(name), required: false, output: '', durationMs: 1, ...(skipped.includes(name) ? { skipped: true } : {}),
      })));
      await runContractGateCheck(roots(), 'PAN-7390', { runGates, exit: vi.fn() as never, warn: vi.fn(), log });
      return runGates.mock.calls.flatMap(([gates]) => Object.keys(gates));
    }

    beforeEach(async () => {
      log.mockClear();
      mkdirSync(join(repoDir, 'a'));
      mkdirSync(join(repoDir, '.overdeck'));
      await commitContractGatesAnd(() => {
        writeTable([{ id: 'r1', paths: ['a/**'] }, { id: 'r2', paths: ['a/**'] }]);
        writeFileSync(join(repoDir, 'a', 'x.ts'), 'export const x = 1;\n');
      });
    });

    it('do not start, and are named with their time', async () => {
      expect(await started()).toEqual(['r1', 'r2']);
      expect(await started()).toEqual([]);
      expect(log.mock.calls.flat().join('\n')).toMatch(/Already passed for this tree, not run again: r1 \(\d{4}-/);
    });

    it('do not start when another row failed, which starts again until it passes', async () => {
      expect(await started({ red: ['r2'] })).toEqual(['r1', 'r2']);
      expect(await started({ red: ['r2'] })).toEqual(['r2']);
      expect(await started()).toEqual(['r2']);
      expect(await started()).toEqual([]);
    });

    it('do not count when the row checked nothing', async () => {
      await started({ skipped: ['r1'] });
      expect(await started()).toEqual(['r1']);
    });

    it('start again in a dirty tree', async () => {
      await started();
      writeFileSync(join(repoDir, 'README.md'), 'edited\n');
      expect(await started()).toEqual(['r1', 'r2']);
    });
  });

  it("includes the error in a failed result block with empty output (ac2)", async () => {
    mkdirSync(join(repoDir, 'a'), { recursive: true });
    await commitContractGatesAnd(() => {
      writeTable([{ id: 'r1', paths: ['a/**'] }]);
      writeFileSync(join(repoDir, 'a', 'x.ts'), 'export const x = 1;\n');
    });

    const result: QualityGateResult = { name: 'r1', passed: false, required: false, output: '', error: 'Command timed out', durationMs: 1 };
    const runGates = vi.fn<typeof runQualityGates>()
      .mockResolvedValue([result]);

    const lines = await runContractGateCheck(roots(), 'PAN-6299', { runGates, exit: vi.fn() as never, warn: vi.fn(), log: vi.fn() });

    expect(lines.join('\n')).toContain('Command timed out');
  });

  it('returns [] without calling runGates, log or warn when there is no table (ac3)', async () => {
    const runGates = vi.fn<typeof runQualityGates>();
    const log = vi.fn();
    const warn = vi.fn();

    const lines = await runContractGateCheck(roots(), 'PAN-6299', { runGates, exit: vi.fn() as never, warn, log });

    expect(lines).toEqual([]);
    expect(runGates).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('returns a line containing scripts/contract-gates.json for invalid JSON', async () => {
    await commitContractGatesAnd(() => {
      mkdirSync(join(repoDir, 'scripts'), { recursive: true });
      writeFileSync(join(repoDir, CONTRACT_GATES_FILE), '{ not json');
    });

    const runGates = vi.fn<typeof runQualityGates>();

    const lines = await runContractGateCheck(roots(), 'PAN-6299', { runGates, exit: vi.fn() as never, warn: vi.fn(), log: vi.fn() });

    expect(lines.join('\n')).toContain(CONTRACT_GATES_FILE);
    expect(runGates).not.toHaveBeenCalled();
  });

  it("returns [] and warns 'could not diff' when origin/main does not exist, without calling runGates (ac4)", async () => {
    await git(['update-ref', '-d', 'refs/remotes/origin/main']);
    await commitContractGatesAnd(() => {
      writeTable([{ id: 'r1', paths: ['a/**'] }]);
    });

    const runGates = vi.fn<typeof runQualityGates>();
    const warn = vi.fn();

    const lines = await runContractGateCheck(roots(), 'PAN-6299', { runGates, exit: vi.fn() as never, warn, log: vi.fn() });

    expect(lines).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not diff'));
    expect(runGates).not.toHaveBeenCalled();
  });

  it('kills gate process groups and exits 143 on SIGTERM, and restores the prior listener count (ac5)', async () => {
    mkdirSync(join(repoDir, 'a'), { recursive: true });
    await commitContractGatesAnd(() => {
      writeTable([{ id: 'r1', paths: ['a/**'] }]);
      writeFileSync(join(repoDir, 'a', 'x.ts'), 'export const x = 1;\n');
    });

    const listenersBefore = process.listenerCount('SIGTERM');
    const killGateGroups = vi.fn().mockReturnValue(0);
    const exit = vi.fn() as unknown as (code: number) => never;
    const runGates = vi.fn<typeof runQualityGates>()
      .mockImplementation(async () => {
        process.emit('SIGTERM');
        return [{ name: 'r1', passed: true, required: false, output: '', durationMs: 1 }];
      });

    await runContractGateCheck(roots(), 'PAN-6299', { runGates, exit, killGateGroups, warn: vi.fn(), log: vi.fn() });

    expect(killGateGroups).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(143);
    expect(process.listenerCount('SIGTERM')).toBe(listenersBefore);
  });
});
