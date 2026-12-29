/** PAN-7881: a real approval gate for the tests of its doors. Needs `setupOverdeckTestDb`, because the entries are rows. */
import type { ToApproveFeed } from '@overdeck/contracts';

import type { DashboardCredential } from '../../src/dashboard/server/routes/dashboard-auth.js';
import { type ApprovalGate, type GateResult, makeApprovalGate } from '../../src/dashboard/server/services/approval-gate.js';

const OWNER: DashboardCredential = { kind: 'root-session' };

export interface TestGate {
  readonly gate: ApprovalGate;
  entries(): Promise<ToApproveFeed['entries']>;
  decided(): Promise<ToApproveFeed['decided']>;
  /** The owner approves the first entry that waits, as it stands. */
  approve(body?: Record<string, unknown>): Promise<GateResult>;
  decline(reason?: string): Promise<GateResult>;
}

export function testGate(now: () => number): TestGate {
  let ids = 0;
  const gate = makeApprovalGate({ now, newId: () => `m-${(ids += 1)}`, describeTarget: (target) => target as never, othersCanWrite: async () => true, log: () => undefined });
  const entries = async (): Promise<ToApproveFeed['entries']> => (await gate.feed()).entries;
  const first = async (): Promise<ToApproveFeed['entries'][number]> => {
    const [entry] = await entries();
    if (entry === undefined) throw new Error('nothing waits');
    return entry;
  };
  return {
    gate,
    entries,
    decided: async () => (await gate.feed()).decided,
    async approve(body = {}) {
      const { id, revision } = await first();
      const result = await gate.approve(OWNER, id, { revision, ...body });
      await gate.idle();
      return result;
    },
    async decline(reason) {
      const { id, revision } = await first();
      const result = gate.decline(OWNER, id, { revision, ...(reason === undefined ? {} : { reason }) });
      await gate.idle();
      return result;
    },
  };
}
