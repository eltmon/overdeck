#!/usr/bin/env node
/**
 * Run one trial run with no other build, type check or test beside it (PAN-7835).
 *
 *     node scripts/voice-trial/all_slots.mjs <command> [args…]
 *
 * Takes every slot of the machine's admission queue (`resources.quality_gate_slots`), each through the normal
 * admission: running gates finish, and new ones wait behind us. It then tries the command until it does not exit
 * with 75 (guard.py: conditions not met, the computer is still cooling down) and gives all slots back.
 *
 * Bounds: 10 minutes from the first slot to the last, then 5 minutes with all of them. Slots of a process that dies
 * are free at once. Exit codes: the command's own, 75 when it could not start.
 */
import { spawn } from 'node:child_process';
import { register } from 'tsx/esm/api';

const COLLECT_MS = 10 * 60_000;
const HOLD_MS = 5 * 60_000;
const RUN_MS = 3 * 60_000; // the calm minute of guard.py and the run: no try later than this before the end
const QUEUE_MS = 60 * 60_000;
const NOT_READY = 75;

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error('usage: node scripts/voice-trial/all_slots.mjs <command> [args…]');
  process.exit(2);
}
register();
const { acquireQualityGateAdmission, readQualityGateQueue } =
  await import(new URL('../../src/lib/cloister/quality-gate-admission.ts', import.meta.url).href);

const log = (line) => console.error(`[all-slots] ${new Date().toTimeString().slice(0, 8)} ${line}`);
const held = [];
let child = null;
let collectTimer = null;

/** Give everything back and leave; tickets still in the queue are dropped when this process ends. */
async function leave(code) {
  await Promise.all(held.splice(0).map((handle) => handle.release()));
  log(`gave the slots back, exit ${code}`);
  process.exit(code);
}
for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]]) {
  process.on(signal, () => { if (child) child.kill(signal); else void leave(code); });
}

function runOnce(end) {
  return new Promise((resolve) => {
    child = spawn(command, args, { stdio: 'inherit', env: { ...process.env, OVERDECK_GATE_ADMITTED: '1' } });
    const timer = setTimeout(() => { log('5 minutes are over'); child.kill('SIGTERM'); }, end - Date.now());
    const done = (code) => { clearTimeout(timer); child = null; resolve(code); };
    child.once('error', (error) => { log(error.message); done(1); });
    child.once('exit', (code, signal) => done(code ?? (signal ? 143 : 1)));
  });
}

const { slots, owners, waiters } = await readQualityGateQueue();
log(`asking for all ${slots} slots; ${owners.length} gates run, ${waiters.length} wait`);
try {
  await Promise.all(Array.from({ length: slots }, async (_, index) => {
    const handle = await acquireQualityGateAdmission({
      workspacePath: process.cwd(), gateName: 'voice-trial', attempt: 1,
      ...(index === 0 ? { footprintKey: 'voice-trial' } : {}), // one of them reserves the memory
    }, { slots, maxWaitMs: QUEUE_MS });
    held.push(handle);
    collectTimer ??= setTimeout(() => { log('could not get all slots in 10 minutes'); void leave(NOT_READY); }, COLLECT_MS);
  }));
} catch (error) {
  log(error.message);
  await leave(NOT_READY);
}
clearTimeout(collectTimer);
const end = Date.now() + HOLD_MS;
log(`holds all ${slots} slots`);
let code = NOT_READY;
while (Date.now() < end - RUN_MS) {
  code = await runOnce(end);
  if (code !== NOT_READY) break;
  await new Promise((resolve) => setTimeout(resolve, 5_000));
}
await leave(code);
