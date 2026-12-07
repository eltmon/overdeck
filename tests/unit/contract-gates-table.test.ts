import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { matchContractGates, parseContractGateTable } from '../../src/lib/work/contract-gates.js';

const repoRoot = join(import.meta.dirname, '..', '..');
const tablePath = join(repoRoot, 'scripts', 'contract-gates.json');

describe('scripts/contract-gates.json', () => {
  it('parses to ok: true with exactly the three overdeck rows', () => {
    const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), 'scripts/contract-gates.json');

    expect(table.ok).toBe(true);
    if (!table.ok) throw new Error('unreachable');
    expect(table.rows.map((row) => row.id)).toEqual([
      'telemetry-docs',
      'react-compiler-coverage',
      'slash-command-manifest',
    ]);
  });

  it('maps changed files to the rows WI-2 specifies', () => {
    const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), 'scripts/contract-gates.json');
    if (!table.ok) throw new Error('unreachable');

    const idsFor = (changedFiles: string[]): string[] =>
      matchContractGates(table.rows, changedFiles).map(({ row }) => row.id);

    expect(idsFor(['packages/contracts/src/telemetry.ts'])).toEqual(['telemetry-docs']);
    expect(idsFor(['src/dashboard/frontend/src/components/NewPanel.tsx'])).toEqual(['react-compiler-coverage']);
    expect(idsFor(['src/dashboard/frontend/src/lib/useThing.ts'])).toEqual(['react-compiler-coverage']);
    expect(idsFor(['src/cli/commands/done.ts'])).toEqual(['slash-command-manifest']);
    expect(idsFor(['README.md', 'src/lib/work/done-preflight.ts'])).toEqual([]);
  });
});
