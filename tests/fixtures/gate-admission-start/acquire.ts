/** PAN-7471: acquire one admission as a `tsx` check does, and print the slot count it got. */
import { acquireQualityGateAdmission } from '../../../src/lib/cloister/quality-gate-admission.js';

const handle = await acquireQualityGateAdmission({ workspacePath: process.cwd(), gateName: 'tsx-check', attempt: 1 });
process.stdout.write(`[gate-settings-slots] ${handle.slots}\n`);
await handle.release();
