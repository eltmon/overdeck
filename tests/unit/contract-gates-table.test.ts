import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { QualityGateResult } from '../../src/lib/cloister/validation.js';
import {
  matchContractGates,
  parseContractGateTable,
  runContractGateCheck,
  type ContractGateRow,
} from '../../src/lib/work/contract-gates.js';

const repoRoot = join(import.meta.dirname, '..', '..');
const tablePath = join(repoRoot, 'scripts', 'contract-gates.json');

/** A folder with a copy of the table. In this repository a mocked pass would be recorded as a real one (PAN-7390). */
let gateRoot: string;
beforeAll(() => {
  gateRoot = mkdtempSync(join(tmpdir(), 'contract-gates-table-'));
  cpSync(tablePath, join(gateRoot, 'scripts', 'contract-gates.json'));
});
afterAll(() => rmSync(gateRoot, { recursive: true, force: true }));

/** PAN-7337: `related-tests` matches nearly every path; its own case covers it. */
function idsFor(rows: ContractGateRow[], changedFiles: string[]): string[] {
  return matchContractGates(rows, changedFiles).map(({ row }) => row.id).filter((id) => id !== 'related-tests');
}

describe('scripts/contract-gates.json', () => {
  it('parses to ok: true with exactly the fourteen overdeck rows', () => {
    const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), 'scripts/contract-gates.json');

    expect(table.ok).toBe(true);
    if (!table.ok) throw new Error('unreachable');
    expect(table.rows.map((row) => row.id)).toEqual([
      'telemetry-docs',
      'github-app-docs',
      'react-compiler-coverage',
      'slash-command-manifest',
      'http-route-lists',
      'delivery-no-loss-audit',
      'hook-bundles',
      'cli-help-stubs',
      'playwright-ci-specs',
      'dashboard-route-guards',
      'workflow-installs',
      'legal-pages',
      'cli-pages',
      'related-tests',
    ]);
  });

  it('maps changed files to the rows WI-2 specifies', () => {
    const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), 'scripts/contract-gates.json');
    if (!table.ok) throw new Error('unreachable');

    expect(idsFor(table.rows, ['packages/contracts/src/telemetry.ts'])).toEqual(['telemetry-docs', 'http-route-lists']);
    expect(idsFor(table.rows, ['src/dashboard/frontend/src/components/NewPanel.tsx'])).toEqual(['react-compiler-coverage']);
    expect(idsFor(table.rows, ['src/dashboard/frontend/src/lib/useThing.ts'])).toEqual(['react-compiler-coverage']);
    // PAN-6352: src/cli is also a delivery-no-loss-audit scan root (SCAN_ROOTS
    // in tests/unit/lib/agents/delivery-no-loss-audit.test.ts), so a cli
    // command change legitimately needs both gates: either one could add an
    // unaudited messageAgent/resumeAgent/deliverAgentMessage call site.
    // PAN-6443: any src/cli change can alter a group's top-level commands, so
    // it also needs the generated root-help stubs check.
    expect(idsFor(table.rows, ['src/cli/commands/done.ts'])).toEqual(['slash-command-manifest', 'delivery-no-loss-audit', 'cli-help-stubs']);
    expect(idsFor(table.rows, ['scripts/generate-cli-help-stubs.ts'])).toEqual(['cli-help-stubs']);
    // PAN-7239: the script that writes the telemetry lists needs the docs check.
    expect(idsFor(table.rows, ['scripts/generate-telemetry-docs.ts'])).toEqual(['telemetry-docs']);
    expect(table.rows.find((row) => row.id === 'telemetry-docs')?.hint).toContain('npx tsx scripts/generate-telemetry-docs.ts');
    expect(idsFor(table.rows, ['README.md'])).toEqual([]);
    // PAN-6079: the hook bundles are build output, so a src/lib change can no
    // longer leave one stale; hook-bundles watches only the hooks' own inputs.
    // PAN-7892: any src/lib file can get a new door to a conversation or an agent.
    expect(idsFor(table.rows, ['src/lib/work/done-preflight.ts'])).toEqual(['delivery-no-loss-audit']);
    // PAN-6567: a new or changed Playwright spec needs the marker guard.
    expect(idsFor(table.rows, ['src/dashboard/frontend/tests/pan-9999-x.spec.ts'])).toEqual(['playwright-ci-specs']);
    // PAN-7089: any workflow file needs the no-direct-install guard.
    expect(idsFor(table.rows, ['.github/workflows/ci.yml'])).toEqual(['workflow-installs']);
    // PAN-7694: a stored table or a time limit of a hosted service also changes the privacy policy.
    expect(idsFor(table.rows, ['services/account/migrations/9999_x.sql'])).toEqual(['legal-pages']);
    expect(idsFor(table.rows, ['docs/legal/privacy.md'])).toEqual(['legal-pages']);
    // PAN-7929: a new pan command needs a page, and a page edit can take a command's last mention.
    expect(idsFor(table.rows, ['cli/overview.mdx'])).toEqual(['cli-pages']);
  });

  it('runs npm run test:related when code or tests change, not for docs or plans (PAN-7337)', () => {
    const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), 'scripts/contract-gates.json');
    if (!table.ok) throw new Error('unreachable');
    const matches = (file: string): boolean =>
      matchContractGates(table.rows, [file]).some(({ row }) => row.id === 'related-tests');

    for (const file of ['src/lib/work/done-preflight.ts', 'packages/contracts/src/rpc.ts', 'tests/unit/telemetry-docs.test.ts']) {
      expect(matches(file), file).toBe(true);
    }
    for (const file of ['README.md', 'docs/TESTING.md', '.pan/drafts/PAN-7337.md']) {
      expect(matches(file), file).toBe(false);
    }
    expect(table.rows.at(-1)?.command).toBe('npm run test:related');
  });

  it('maps route-list changes to http-route-lists and nothing unrelated (PAN-6343)', () => {
    const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), 'scripts/contract-gates.json');
    if (!table.ok) throw new Error('unreachable');

    // PAN-6352: delivery-no-loss-audit's SCAN_ROOTS include the whole
    // src/dashboard/server tree (every route and service file in it can add
    // an unaudited call site), so files under it legitimately gain that gate
    // alongside http-route-lists. PAN-6343's "nothing broader" guarantee is
    // about gates unrelated to message delivery (react-compiler-coverage,
    // telemetry-docs, slash-command-manifest), not this one.
    expect(idsFor(table.rows, ['src/dashboard/server/route-scopes.ts'])).toEqual(['http-route-lists', 'delivery-no-loss-audit', 'dashboard-route-guards']);
    expect(idsFor(table.rows, ['src/dashboard/server/routes/browser-agent.ts'])).toEqual(['http-route-lists', 'delivery-no-loss-audit', 'dashboard-route-guards']);
    expect(idsFor(table.rows, ['packages/contracts/src/rpc.ts'])).toEqual(['http-route-lists']);
    expect(idsFor(table.rows, ['tests/unit/lib/overdeck/no-loss-matrix.ts'])).toEqual(['http-route-lists']);
    // PAN-6344: http-route-lists now has a routes/<dir>/*.ts pattern per nested
    // module directory, so a nested implementation file triggers it too; a test
    // file (inside __tests__/ or *.test.ts) never does, in top-level or nested
    // directories alike. Both are still inside delivery-no-loss-audit's
    // recursive scan of the whole server tree. PAN-6341: dashboard-route-guards
    // also fires, because route-auth-policy.test.ts builds every route
    // makeRoutesLayer registers, nested modules included.
    expect(idsFor(table.rows, ['src/dashboard/server/routes/__tests__/usage.test.ts'])).toEqual(['delivery-no-loss-audit', 'dashboard-route-guards']);
    expect(idsFor(table.rows, ['src/dashboard/server/routes/agents/index.ts'])).toEqual(['http-route-lists', 'delivery-no-loss-audit', 'dashboard-route-guards']);
    expect(idsFor(table.rows, ['src/dashboard/server/routes/workspaces/__tests__/uat-stack-actions.test.ts'])).toEqual(['delivery-no-loss-audit', 'dashboard-route-guards']);
    expect(idsFor(table.rows, ['src/dashboard/server/server.ts'])).toEqual(['delivery-no-loss-audit', 'dashboard-route-guards']);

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

  it('maps hook-bundle inputs to hook-bundles (PAN-6419, narrowed by PAN-6079)', () => {
    const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), 'scripts/contract-gates.json');
    if (!table.ok) throw new Error('unreachable');

    for (const file of [
      'sync-sources/hooks/record-cost-event.ts',
      'sync-sources/hooks/tsdown.config.ts',
      'scripts/check-hook-bundles.mjs',
      'package.json',
      'bun.lock',
    ]) {
      expect(idsFor(table.rows, [file]), file).toEqual(['hook-bundles']);
    }
    // src/lib is a delivery-no-loss-audit scan root only, inlined code of a hook included.
    for (const file of ['src/lib/cloister/merge-agent.ts', 'src/lib/cost.ts']) {
      expect(idsFor(table.rows, [file]), file).toEqual(['delivery-no-loss-audit']);
    }
    // Hooks that need no build, nested git hooks and inlined contracts code match no gate.
    for (const file of [
      'packages/contracts/src/types.ts',
      'sync-sources/hooks/codex-notify-hook',
      'sync-sources/hooks/git-hooks/post-checkout',
      'packages/contracts/package.json',
    ]) {
      expect(idsFor(table.rows, [file]), file).toEqual([]);
    }

    const row = table.rows.find((candidate) => candidate.id === 'hook-bundles');
    // D9: install from the committed lockfile, then build and scan.
    expect(row?.command).toBe(
      'export PATH="$HOME/.bun/bin:$PATH" && bun install --frozen-lockfile && node scripts/check-hook-bundles.mjs',
    );
    expect(row?.hint).toContain('never commit them');
    expect(row?.hint).toContain('run bun install and commit bun.lock');
  });

  it('refuses pan done with the hook-bundles hint when a hook source changes (PAN-6419, PAN-6079)', async () => {
    const runGates = vi.fn(async (gates: Record<string, { command: string }>) => {
      expect(Object.keys(gates)).toEqual(['hook-bundles', 'related-tests']);
      expect(gates['hook-bundles'].command).toContain('bun install --frozen-lockfile && node scripts/check-hook-bundles.mjs');
      const result: QualityGateResult = {
        name: 'hook-bundles',
        passed: false,
        required: false,
        output: '✖ sync-sources/hooks/record-cost-event.js builds a bundle that imports yaml, which cannot resolve at ~/.overdeck/bin/',
        durationMs: 1,
      };
      return [result, { name: 'related-tests', passed: true, required: false, output: '', durationMs: 1 }];
    });

    const failures = await runContractGateCheck(
      [{ repoKey: 'overdeck', dir: gateRoot, targetBranch: 'main' }],
      'PAN-6419',
      {
        changedFiles: async () => ['sync-sources/hooks/record-cost-event.ts'],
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
    expect(text).toContain('Triggered by: sync-sources/hooks/record-cost-event.ts');
    expect(text).toContain('Fix: A hook bundle keeps a package import');
    expect(text).toContain('imports yaml');
  });

  it('maps dashboard route-guard inputs to dashboard-route-guards (PAN-6341)', () => {
    const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), 'scripts/contract-gates.json');
    if (!table.ok) throw new Error('unreachable');

    // Nested route module: http-route-lists' routes/misc/*.ts pattern and the auth policy test both fire (PAN-6344).
    expect(idsFor(table.rows, ['src/dashboard/server/routes/misc/meta.ts'])).toEqual(['http-route-lists', 'delivery-no-loss-audit', 'dashboard-route-guards']);
    expect(idsFor(table.rows, ['src/dashboard/server/ws-rpc.ts'])).toEqual(['delivery-no-loss-audit', 'dashboard-route-guards']);
    for (const file of [
      'src/dashboard/server/route-auth-policy.ts',
      'src/dashboard/server/remote-request-gate.ts',
      'src/dashboard/server/public-mcp-funnel.ts',
      'src/dashboard/server/linked-conversation-proxy.ts',
      'src/dashboard/server/isolated-agent-fence.ts',
      'src/dashboard/server/link-fence.ts',
      'src/dashboard/server/channel-listener.ts',
      'src/dashboard/server/relay-ingress-guard.ts',
      'src/dashboard/server/__tests__/isolated-agent-fence.test.ts',
      'src/dashboard/server/__tests__/link-fence.test.ts',
      'src/dashboard/server/__tests__/route-auth-policy.test.ts',
      'src/dashboard/server/__tests__/gate-target-variants.ts',
    ]) {
      expect(idsFor(table.rows, [file]), file).toEqual(['delivery-no-loss-audit', 'dashboard-route-guards']);
    }
    // Outside src/dashboard/server, but src/lib is a scan root of the audit too (PAN-7892).
    expect(idsFor(table.rows, ['src/lib/access-tokens.ts'])).toEqual(['delivery-no-loss-audit', 'dashboard-route-guards']);
    // Server files no route guard reads stay off the row.
    expect(idsFor(table.rows, ['src/dashboard/server/team-member-fence.ts'])).toEqual(['delivery-no-loss-audit']);
    expect(idsFor(table.rows, ['src/dashboard/server/services/team-membership.ts'])).toEqual(['delivery-no-loss-audit']);
    // The route files of the PRs the guards caught only in CI (#6265, #6266, #6269, #6278, #6296).
    for (const file of [
      'src/dashboard/server/routes/browser-cookie-import.ts',
      'src/dashboard/server/routes/browser-design.ts',
      'src/dashboard/server/routes/browser-agent-observe.ts',
      'src/dashboard/server/routes/browser-dev-servers.ts',
      'src/dashboard/server/routes/browser-extensions.ts',
    ]) {
      expect(idsFor(table.rows, [file]), file).toContain('dashboard-route-guards');
    }

    const row = table.rows.find((candidate) => candidate.id === 'dashboard-route-guards');
    for (const testFile of [
      'src/dashboard/server/__tests__/isolated-agent-fence.test.ts',
      'src/dashboard/server/__tests__/link-fence.test.ts',
      'src/dashboard/server/__tests__/route-auth-policy.test.ts',
    ]) {
      expect(row?.command, testFile).toContain(testFile);
    }
    // route-scopes.test.ts already runs under http-route-lists; never twice.
    expect(row?.command).not.toContain('route-scopes.test.ts');
    for (const name of ['ISOLATED_ROUTE_CLASS', 'EXPECT_EXACT', 'LINK_AGENT_ROUTE_CLASS', 'UNGATED_ROUTE_POLICIES', 'RAW_NODE_HANDLERS']) {
      expect(row?.hint, name).toContain(name);
    }
  });

  it('covers every routes/ subdirectory with http-route-lists and never __tests__ (PAN-6344)', () => {
    const table = parseContractGateTable(readFileSync(tablePath, 'utf8'), 'scripts/contract-gates.json');
    if (!table.ok) throw new Error('unreachable');

    const routesDir = join(repoRoot, 'src', 'dashboard', 'server', 'routes');
    const subdirs: string[] = [];
    const walk = (dir: string, rel: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === '__tests__') continue;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        subdirs.push(childRel);
        walk(join(dir, entry.name), childRel);
      }
    };
    walk(routesDir, '');
    expect(subdirs.length).toBeGreaterThan(0);
    for (const sub of subdirs) {
      expect(idsFor(table.rows, [`src/dashboard/server/routes/${sub}/probe.ts`]), sub).toContain('http-route-lists');
      expect(idsFor(table.rows, [`src/dashboard/server/routes/${sub}/__tests__/probe.test.ts`]), sub).not.toContain('http-route-lists');
    }
    expect(idsFor(table.rows, ['src/dashboard/server/routes/__tests__/usage.test.ts'])).not.toContain('http-route-lists');
  });

  it('refuses pan done with the dashboard-route-guards hint when a nested route module changes (PAN-6341)', async () => {
    const runGates = vi.fn(async (gates: Record<string, { command: string }>) => {
      expect(Object.keys(gates)).toEqual(['http-route-lists', 'delivery-no-loss-audit', 'dashboard-route-guards', 'related-tests']);
      expect(gates['dashboard-route-guards'].command).toContain('route-auth-policy.test.ts');
      const results: QualityGateResult[] = [
        {
          name: 'http-route-lists',
          passed: true,
          required: false,
          output: '',
          durationMs: 1,
        },
        {
          name: 'delivery-no-loss-audit',
          passed: true,
          required: false,
          output: '',
          durationMs: 1,
        },
        {
          name: 'dashboard-route-guards',
          passed: false,
          required: false,
          output: "AssertionError: expected [ 'POST /api/widgets' ] to deeply equal []",
          durationMs: 1,
        },
        { name: 'related-tests', passed: true, required: false, output: '', durationMs: 1 },
      ];
      return results;
    });

    const failures = await runContractGateCheck(
      [{ repoKey: 'overdeck', dir: gateRoot, targetBranch: 'main' }],
      'PAN-6341',
      {
        changedFiles: async () => ['src/dashboard/server/routes/misc/meta.ts'],
        runGates: runGates as never,
        killGateGroups: () => 0,
        exit: ((code: number) => { throw new Error(`exit ${code}`); }) as never,
        warn: () => {},
        log: () => {},
      },
    );

    expect(runGates).toHaveBeenCalledTimes(1);
    const text = failures.join('\n');
    expect(text).toContain('Contract gate failed: dashboard-route-guards');
    expect(text).toContain('Triggered by: src/dashboard/server/routes/misc/meta.ts');
    expect(text).toContain('Fix: A new or changed dashboard route');
    expect(text).toContain("POST /api/widgets");
    expect(text).not.toContain('Contract gate failed: delivery-no-loss-audit');
    expect(text).not.toContain('Contract gate failed: http-route-lists');
  });
});
