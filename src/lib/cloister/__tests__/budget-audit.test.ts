/** PAN-6517 D-15: the budget audit log door. */
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetBudgetAuditForTests, appendBudgetAudit, type BudgetAuditEntry, budgetAuditPath, readBudgetAudit } from '../budget-audit.js';

let home: string;
const savedHome = process.env.OVERDECK_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-6517-audit-'));
  process.env.OVERDECK_HOME = home;
  _resetBudgetAuditForTests();
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

function entry(overrides: Partial<BudgetAuditEntry> = {}): BudgetAuditEntry {
  return {
    holdId: 'h1', scopeKey: 'book:demo:b1', issueId: 'DEMO-1', reasons: ['spend-exhausted'], add: { usd: 5 },
    allowUnpriced: false, reason: 'more room', by: 'operator:dashboard', ...overrides,
  };
}

describe('budget audit log', () => {
  it('orders concurrent appends by seq in file order', async () => {
    await Promise.all([appendBudgetAudit(entry({ holdId: 'h1' })), appendBudgetAudit(entry({ holdId: 'h2' }))]);
    const raw = readFileSync(budgetAuditPath(), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { seq: number; holdId: string });
    expect(raw.map((line) => [line.seq, line.holdId])).toEqual([[1, 'h1'], [2, 'h2']]);
    expect((await readBudgetAudit())[0]).toMatchObject({ event: 'budget.resumed', scopeKey: 'book:demo:b1', add: { usd: 5 }, by: 'operator:dashboard' });
  });

  it('trims the reason to 500 characters and redacts credentials', async () => {
    const reason = `token odt_ab12 leaked ${'x'.repeat(700)}`;
    const line = await appendBudgetAudit(entry({ reason, add: { usd: 5, ...({ token: 'odk_secret' } as object) } }));
    expect(line.reason).toHaveLength(500);
    expect(line.reason).toContain('[redacted]');
    expect(readFileSync(budgetAuditPath(), 'utf8')).not.toMatch(/odt_ab12|odk_secret/);
  });

  it('rejects a failed write and gives the next line the unused seq', async () => {
    await appendBudgetAudit(entry({ holdId: 'h1' }));
    const logs = join(home, 'logs');
    renameSync(logs, `${logs}.saved`);
    writeFileSync(logs, 'not a directory');
    await expect(appendBudgetAudit(entry({ holdId: 'h2' }))).rejects.toThrow();
    rmSync(logs);
    renameSync(`${logs}.saved`, logs);
    const next = await appendBudgetAudit(entry({ holdId: 'h3' }));
    expect(next.seq).toBe(2);
    expect((await readBudgetAudit()).map((line) => [line.seq, line.holdId])).toEqual([[1, 'h1'], [2, 'h3']]);
  });
});
