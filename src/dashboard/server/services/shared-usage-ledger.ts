/**
 * The dashboard process's usage ledger. Apart from `usage-ledger.ts`, because the
 * database worker builds a ledger of its own from that file (PAN-7176).
 */
import { runDashboardDbJob } from './dashboard-db-task.js';
import { createUsageLedger, usageLedgerKeptFile, type UsageLedger } from './usage-ledger.js';

let singleton: UsageLedger | null = null;

/** The ledger over the real archive. */
export function getUsageLedger(): UsageLedger {
  singleton ??= createUsageLedger({ keptFile: usageLedgerKeptFile(), rebuild: () => runDashboardDbJob('rebuildUsageLedger') });
  return singleton;
}
