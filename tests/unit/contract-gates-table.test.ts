import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { QualityGateResult } from '../../src/lib/cloister/validation.js';
import { matchContractGates, parseContractGateTable, runContractGateCheck } from '../../src/lib/work/contract-gates.js';

const repoRoot = join(import.meta.dirname, '..', '..');
const tablePath = join(repoRoot, 'scripts', 'contract-gates.json');

describe('scripts/contract-gates.json', () => {
  it('parses to ok: true with exactly the eight overdeck rows', () => {
    const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), 'scripts/contract-gates.json');

    expect(table.ok).toBe(true);
    if (!table.ok) throw new Error('unreachable');
    expect(table.rows.map((row) => row.id)).toEqual([
      'telemetry-docs',
      'react-compiler-coverage',
      'slash-command-manifest',
      'http-route-lists',
      'delivery-no-loss-audit',
      'hook-bundles',
      'cli-help-stubs',
      'playwright-ci-specs',
    ]);
  });

  it('maps changed files to the rows WI-2 specifies', () => {
    const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), 'scripts/contract-gates.json');
    if (!table.ok) throw new Error('unreachable');

    const idsFor = (changedFiles: string[]): string[] =>
      matchContractGates(table.rows, changedFiles).map(({ row }) => row.id);

    expect(idsFor(['packages/contracts/src/telemetry.ts'])).toEqual(['telemetry-docs', 'http-route-lists', 'hook-bundles']);
    expect(idsFor(['src/dashboard/frontend/src/components/NewPanel.tsx'])).toEqual(['react-compiler-coverage']);
    expect(idsFor(['src/dashboard/frontend/src/lib/useThing.ts'])).toEqual(['react-compiler-coverage']);
    // PAN-6352: src/cli is also a delivery-no-loss-audit scan root (SCAN_ROOTS
    // in tests/unit/lib/agents/delivery-no-loss-audit.test.ts), so a cli
    // command change legitimately needs both gates: either one could add an
    // unaudited messageAgent/resumeAgent/deliverAgentMessage call site.
    // PAN-6443: any src/cli change can alter a group's top-level commands, so
    // it also needs the generated root-help stubs check.
    expect(idsFor(['src/cli/commands/done.ts'])).toEqual(['slash-command-manifest', 'delivery-no-loss-audit', 'cli-help-stubs']);
    expect(idsFor(['scripts/generate-cli-help-stubs.ts'])).toEqual(['cli-help-stubs']);
    expect(idsFor(['README.md'])).toEqual([]);
    // PAN-6419: every src/lib file can be inlined into record-cost-event.js.
    expect(idsFor(['src/lib/work/done-preflight.ts'])).toEqual(['hook-bundles']);
    // PAN-6567: a new or changed Playwright spec needs the marker guard.
    expect(idsFor(['src/dashboard/frontend/tests/pan-9999-x.spec.ts'])).toEqual(['playwright-ci-specs']);
  });

  it('maps route-list changes to http-route-lists and nothing unrelated (PAN-6343)', () => {
    const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), 'scripts/contract-gates.json');
    if (!table.ok) throw new Error('unreachable');

    const idsFor = (changedFiles: string[]): string[] =>
      matchContractGates(table.rows, changedFiles).map(({ row }) => row.id);

    // PAN-6352: delivery-no-loss-audit's SCAN_ROOTS include the whole
    // src/dashboard/server tree (every route and service file in it can add
    // an unaudited call site), so files under it legitimately gain that gate
    // alongside http-route-lists. PAN-6343's "nothing broader" guarantee is
    // about gates unrelated to message delivery (react-compiler-coverage,
    // telemetry-docs, slash-command-manifest), not this one.
    expect(idsFor(['src/dashboard/server/route-scopes.ts'])).toEqual(['http-route-lists', 'delivery-no-loss-audit']);
    expect(idsFor(['src/dashboard/server/routes/browser-agent.ts'])).toEqual(['http-route-lists', 'delivery-no-loss-audit']);
    expect(idsFor(['packages/contracts/src/rpc.ts'])).toEqual(['http-route-lists', 'hook-bundles']);
    expect(idsFor(['tests/unit/lib/overdeck/no-loss-matrix.ts'])).toEqual(['http-route-lists']);
    // Both outside http-route-lists' narrow routes/*.ts glob (no no-loss-matrix
    // row needed for a nested implementation file or a test), but inside
    // delivery-no-loss-audit's recursive scan of the whole server tree.
    expect(idsFor(['src/dashboard/server/routes/__tests__/usage.test.ts'])).toEqual(['delivery-no-loss-audit']);
    expect(idsFor(['src/dashboard/server/routes/agents/index.ts'])).toEqual(['delivery-no-loss-audit']);
    expect(idsFor(['src/dashboard/server/server.ts'])).toEqual(['delivery-no-loss-audit']);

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

  it('maps hook-bundle inputs to hook-bundles (PAN-6419)', () => {
    const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), 'scripts/contract-gates.json');
    if (!table.ok) throw new Error('unreachable');
    const idsFor = (changedFiles: string[]): string[] =>
      matchContractGates(table.rows, changedFiles).map(({ row }) => row.id);

    for (const file of [
      'packages/contracts/src/types.ts',
      'src/lib/cost.ts',
      'sync-sources/hooks/record-cost-event.ts',
      'sync-sources/hooks/record-cost-event.js',
      'sync-sources/hooks/record-cost-event.d.ts',
      'sync-sources/hooks/tsdown.config.ts',
      'scripts/check-hook-bundles.mjs',
      'package.json',
      'bun.lock',
    ]) {
      expect(idsFor([file]), file).toEqual(['hook-bundles']);
    }
    // src/lib/cloister is also a delivery-no-loss-audit scan root.
    expect(idsFor(['src/lib/cloister/merge-agent.ts'])).toEqual(['delivery-no-loss-audit', 'hook-bundles']);
    // Shell hooks and nested git hooks are not tsdown inputs.
    for (const file of [
      'sync-sources/hooks/stop-hook',
      'sync-sources/hooks/git-hooks/post-checkout',
      'packages/contracts/package.json',
    ]) {
      expect(idsFor([file]), file).toEqual([]);
    }

    const row = table.rows.find((candidate) => candidate.id === 'hook-bundles');
    // D9: install from the committed lockfile, then compare.
    expect(row?.command).toBe(
      'export PATH="$HOME/.bun/bin:$PATH" && bun install --frozen-lockfile && node scripts/check-hook-bundles.mjs',
    );
    expect(row?.hint).toContain('Run npm run build:scripts and commit sync-sources/hooks/*');
    expect(row?.hint).toContain('run bun install and commit bun.lock');
  });

  it('refuses pan done with the hook-bundles hint when an inlined contracts file changes (PAN-6419)', async () => {
    const runGates = vi.fn(async (gates: Record<string, { command: string }>) => {
      expect(Object.keys(gates)).toEqual(['hook-bundles']);
      expect(gates['hook-bundles'].command).toContain('bun install --frozen-lockfile && node scripts/check-hook-bundles.mjs');
      const result: QualityGateResult = {
        name: 'hook-bundles',
        passed: false,
        required: false,
        output: "✖ sync-sources/hooks/record-cost-event.js is stale — run 'npm run build:scripts' and commit the result (PAN-5879).",
        durationMs: 1,
      };
      return [result];
    });

    const failures = await runContractGateCheck(
      [{ repoKey: 'overdeck', dir: repoRoot, targetBranch: 'main' }],
      'PAN-6419',
      {
        changedFiles: async () => ['packages/contracts/src/types.ts'],
        runGates: runGates as never,
        killGateGroups: () => 0,
        exit: ((code: number) => { throw new Error(`exit ${code}`); }) as never,
        warn: () => {},
        log: () => {},
      },
    );

    expect(runGates).toHaveBeenCalledTimes(1);
    const text = failures.join('\n');
    expect(text).toContain('Contract gate failed: hook-bundles');
    expect(text).toContain('Triggered by: packages/contracts/src/types.ts');
    expect(text).toContain('Fix: Run npm run build:scripts and commit sync-sources/hooks/*');
    expect(text).toContain('record-cost-event.js is stale');
  });
});
