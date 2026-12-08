import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { matchContractGates, parseContractGateTable } from '../../src/lib/work/contract-gates.js';

const repoRoot = join(import.meta.dirname, '..', '..');
const tablePath = join(repoRoot, 'scripts', 'contract-gates.json');

describe('scripts/contract-gates.json', () => {
  it('parses to ok: true with exactly the four overdeck rows', () => {
    const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), 'scripts/contract-gates.json');

    expect(table.ok).toBe(true);
    if (!table.ok) throw new Error('unreachable');
    expect(table.rows.map((row) => row.id)).toEqual([
      'telemetry-docs',
      'react-compiler-coverage',
      'slash-command-manifest',
      'http-route-lists',
    ]);
  });

  it('maps changed files to the rows WI-2 specifies', () => {
    const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), 'scripts/contract-gates.json');
    if (!table.ok) throw new Error('unreachable');

    const idsFor = (changedFiles: string[]): string[] =>
      matchContractGates(table.rows, changedFiles).map(({ row }) => row.id);

    expect(idsFor(['packages/contracts/src/telemetry.ts'])).toEqual(['telemetry-docs', 'http-route-lists']);
    expect(idsFor(['src/dashboard/frontend/src/components/NewPanel.tsx'])).toEqual(['react-compiler-coverage']);
    expect(idsFor(['src/dashboard/frontend/src/lib/useThing.ts'])).toEqual(['react-compiler-coverage']);
    expect(idsFor(['src/cli/commands/done.ts'])).toEqual(['slash-command-manifest']);
    expect(idsFor(['README.md', 'src/lib/work/done-preflight.ts'])).toEqual([]);
  });

  it('maps route-list changes to http-route-lists and nothing broader (PAN-6343)', () => {
    const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), 'scripts/contract-gates.json');
    if (!table.ok) throw new Error('unreachable');

    const idsFor = (changedFiles: string[]): string[] =>
      matchContractGates(table.rows, changedFiles).map(({ row }) => row.id);

    expect(idsFor(['src/dashboard/server/route-scopes.ts'])).toEqual(['http-route-lists']);
    expect(idsFor(['src/dashboard/server/routes/browser-agent.ts'])).toEqual(['http-route-lists']);
    expect(idsFor(['packages/contracts/src/rpc.ts'])).toEqual(['http-route-lists']);
    expect(idsFor(['tests/unit/lib/overdeck/no-loss-matrix.ts'])).toEqual(['http-route-lists']);
    expect(idsFor(['src/dashboard/server/routes/__tests__/usage.test.ts'])).toEqual([]);
    expect(idsFor(['src/dashboard/server/routes/agents/index.ts'])).toEqual([]);
    expect(idsFor(['src/dashboard/server/server.ts'])).toEqual([]);

    const row = table.rows.find((candidate) => candidate.id === 'http-route-lists');
    for (const listFile of [
      'tests/unit/lib/overdeck/no-loss-matrix.ts',
      'packages/contracts/src/telemetry.ts',
      'TELEMETRY_CLIENT_ROUTES',
      'TELEMETRY_CLIENT_ROUTE_AREAS',
      'docs/TELEMETRY.md',
    ]) {
      expect(row?.hint, listFile).toContain(listFile);
    }
    for (const testFile of [
      'src/dashboard/server/__tests__/route-scopes.test.ts',
      'tests/unit/lib/overdeck/no-loss-matrix.test.ts',
      'tests/unit/contracts/telemetry-client-route.test.ts',
    ]) {
      expect(row?.command, testFile).toContain(testFile);
    }
  });
});
