/** PAN-7881: a real approval gate for the tests of its doors. Needs `setupOverdeckTestDb`, because the entries are rows. */
import { AUTOMATIC_SECONDS, type ToApproveFeed } from '@overdeck/contracts';

import type { DashboardCredential } from '../../src/dashboard/server/routes/dashboard-auth.js';
import { type ApprovalGate, type ApprovalGateDeps, type GateResult, makeApprovalGate } from '../../src/dashboard/server/services/approval-gate.js';
import type { PlacePeople } from '../../src/dashboard/server/services/approval-last-look.js';
import { ChatFiles } from '../../src/dashboard/server/services/chat-files.js';

const OWNER: DashboardCredential = { kind: 'root-session' };

export interface TestGate {
  readonly gate: ApprovalGate;
  /** The owner looks at messages of Overdeck first (PAN-8465). On here, so a test sees the card; set false to send at once. */
  readonly settings: { showFirst: boolean };
  entries(): Promise<ToApproveFeed['entries']>;
  decided(): Promise<ToApproveFeed['decided']>;
  /** The owner approves the first entry that waits, as it stands. */
  approve(body?: Record<string, unknown>): Promise<GateResult>;
  decline(reason?: string): Promise<GateResult>;
  /** The owner switches automatic approval on for the writer of the first entry that waits (PAN-8246), or for the person it is for (PAN-8410). */
  switchOn(seconds?: number): Promise<GateResult>;
  /** Seconds go by at the gate, with its clock running. One jump would count as sleep. The clock of the test does not move. */
  pass(seconds: number): Promise<void>;
}

/** A place of which the service does not tell who is from outside. */
const UNKNOWN_PEOPLE: PlacePeople = { members: async () => null, isOutside: async () => false };

/** `files` are the ones that the handler under test uses. */
export function testGate(now: () => number, files: ApprovalGateDeps['files'] = new ChatFiles(), people: PlacePeople = UNKNOWN_PEOPLE): TestGate {
  let ids = 0;
  let passedMs = 0;
  const settings = { showFirst: true };
  const gate = makeApprovalGate({ now: () => now() + passedMs, newId: () => `m-${(ids += 1)}`, describeTarget: (target) => target as never, othersCanWrite: async () => true, files, people, log: () => undefined,
    showFirst: () => settings.showFirst, saveShowFirst: async (showFirst) => { settings.showFirst = showFirst; } });
  const entries = async (): Promise<ToApproveFeed['entries']> => (await gate.feed()).entries;
  const first = async (): Promise<ToApproveFeed['entries'][number]> => {
    const [entry] = await entries();
    if (entry === undefined) throw new Error('nothing waits');
    return entry;
  };
  return {
    gate,
    settings,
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
    async switchOn(seconds = AUTOMATIC_SECONDS.default) {
      await gate.tick();
      const result = await gate.switchOn(OWNER, (await first()).id, { seconds });
      await gate.idle();
      return result;
    },
    async pass(seconds) {
      for (let second = 0; second < seconds; second += 1) {
        passedMs += 1_000;
        await gate.tick();
      }
      await gate.idle();
    },
  };
}
