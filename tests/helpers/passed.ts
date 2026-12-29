/** PAN-7881: ways past the approval gate, for a test of what comes after it. Loads nothing. */
import type { ApprovalGate, Passed } from '../../src/dashboard/server/services/approval-gate.js';

/** Only the gate can make a `Passed`; a test says so with this. */
export const PASSED_OWNER = { by: 'owner' } as unknown as Passed;
export const PASSED_NO_MODEL = { by: 'no-model' } as unknown as Passed;
export const passedByApproval = (entryId: string): Passed => ({ by: 'approval', entryId }) as unknown as Passed;

/** Lets everybody through. */
export const OPEN_GATE: Pick<ApprovalGate, 'admit' | 'register'> = { admit: async () => PASSED_OWNER, register: () => () => undefined };
