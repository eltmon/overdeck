/**
 * PAN-6517 test fixture: a temporary OVERDECK_HOME with cloister.toml, one
 * project (`demo`, prefix DEMO), optional order book and workspace plans, and
 * fresh module instances that read it. Not a test file itself.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';

export interface FixtureOptions {
  enforce?: boolean;
  reserveUsd?: number;
  /** Raw `budget:` block for the demo project, written as JSON-compatible YAML. */
  projectBudget?: Record<string, unknown>;
  /** Set these as `issue_prefixes` in place of the project's `issue_prefix: DEMO`. */
  issuePrefixes?: string[];
  /** PAN-7807: a second project that shares the first of the project's prefixes, and the stored homes. */
  sharedWith?: { key: string; homes: Record<string, string> };
  /** A running order book with these issues and this budget. */
  book?: { issues: string[]; budget?: Record<string, number> };
}

export const BOOK_ID = '2026-12-14-factory';

export async function budgetFixture(options: FixtureOptions = {}) {
  const savedHome = process.env.OVERDECK_HOME;
  const home = join(tmpdir(), `pan-6517-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const projectRoot = join(home, 'demo');
  const panDir = join(projectRoot, '.pan');
  mkdirSync(panDir, { recursive: true });
  process.env.OVERDECK_HOME = home;

  const budgets = options.enforce === undefined ? '' : `[budgets]\nenforce = ${options.enforce}\nreserve_usd = ${options.reserveUsd ?? 0}\n`;
  writeFileSync(join(home, 'cloister.toml'), budgets);
  const budgetYaml = options.projectBudget
    ? `    budget:\n${Object.entries(options.projectBudget).map(([key, value]) => `      ${key}: ${JSON.stringify(value)}`).join('\n')}\n`
    : '';
  writeFileSync(join(home, 'projects.yaml'), `projects:\n  demo:\n    name: demo\n    path: ${projectRoot}\n    ${options.issuePrefixes ? `issue_prefixes: ${JSON.stringify(options.issuePrefixes)}` : 'issue_prefix: DEMO'}\n${budgetYaml}${options.sharedWith ? `  ${options.sharedWith.key}:\n    name: ${options.sharedWith.key}\n    path: ${join(home, options.sharedWith.key)}\n    issue_prefix: ${options.issuePrefixes?.[0] ?? 'DEMO'}\n` : ''}`);
  for (const [issue, key] of Object.entries(options.sharedWith?.homes ?? {})) {
    mkdirSync(join(home, 'issue-members'), { recursive: true });
    writeFileSync(join(home, 'issue-members', `${issue.toLowerCase()}.json`), JSON.stringify({ version: 1, issue, home: key, members: [] }));
  }

  vi.resetModules();
  const infra = await import('../../overdeck/infra.js');
  infra.closeOverdeckDatabase();
  const config = await import('../config.js');
  config.clearCloisterConfigCache();
  const gate = await import('../factory-limits-gate.js');
  const store = await import('../factory-limits-store.js');
  const costSync = await import('../../overdeck/cost-sync.js');

  if (options.book) {
    const writer = await import('../../orders/writer.js');
    await writer.createBook(panDir, { id: BOOK_ID, name: 'Factory' });
    await writer.addItems(panDir, BOOK_ID, options.book.issues.map((issue, index) => ({ issue, lane: 'A' as const, order: index + 1, prereqs: [], reVerify: false })), 'operator');
    if (options.book.budget) await writer.setSettings(panDir, BOOK_ID, { budget: options.book.budget });
    await writer.setStatus(panDir, BOOK_ID, 'running');
  }

  let costSeq = 0;
  return {
    home,
    projectRoot,
    panDir,
    gate,
    store,
    infra,
    /** The workspace path of an issue; writes its plan when `budget` is given (a workflow pin snapshot budget). */
    workspace(issueId: string, pin?: { budget?: unknown } | 'invalid-pin'): string {
      const workspace = join(projectRoot, 'workspaces', `feature-${issueId.toLowerCase()}`);
      const specs = join(workspace, '.pan', 'specs');
      mkdirSync(specs, { recursive: true });
      const metadata = pin === undefined ? {} : pin === 'invalid-pin' ? { workflow: 'garbage' } : { workflow: { id: 'fix', version: 1, resolved: pin } };
      writeFileSync(join(specs, `2026-12-14-${issueId.toUpperCase()}-plan.xbrief.json`), JSON.stringify({
        xBRIEFInfo: { version: '0.8' },
        plan: { id: issueId.toLowerCase(), uid: `uid-${issueId.toLowerCase()}`, title: 'Plan', status: 'running', metadata, items: [{ id: 'a', title: 'A', status: 'pending' }] },
      }));
      return workspace;
    },
    cost(issueId: string, usd: number, at = Date.now(), agentId = `agent-${issueId.toLowerCase()}`): void {
      costSeq += 1;
      costSync.insertCostEvent({
        ts: new Date(at).toISOString(), type: 'cost', agentId, issueId, sessionType: 'implementation',
        provider: 'anthropic', model: 'claude-opus-5-5', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: usd, requestId: `fixture-${costSeq}`,
      });
    },
    /** Rows in a budget table; 0 when the tables were never created. */
    count(table: string, where = '1 = 1'): number {
      const db = infra.getOverdeckDatabase();
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      if (!exists) return 0;
      return (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
    },
    cleanup(): void {
      infra.closeOverdeckDatabase();
      if (savedHome === undefined) delete process.env.OVERDECK_HOME;
      else process.env.OVERDECK_HOME = savedHome;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

export type BudgetFixture = Awaited<ReturnType<typeof budgetFixture>>;
