import { describe, expect, it } from 'vitest';
import { matchContractGates, parseContractGateTable, type ContractGateRow } from '../contract-gates.js';

const SOURCE = 'scripts/contract-gates.json';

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
