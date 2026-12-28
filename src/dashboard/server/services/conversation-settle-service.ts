/**
 * Hosts the settle pass (src/lib/overdeck/conversation-settle-pass.ts, PAN-7712)
 * with the dashboard's real liveness and transcript doors: the first pass 45 s
 * after start, then one every 60 s, never two at once. It is not part of the
 * pull request sweep, which returns early while GitHub is paused: a wake must
 * not wait for GitHub. It also runs while the Deacon is frozen.
 */
import { listOpenWorkerParents } from '../../../lib/agents/worker/open-workers.js';
import { listLiveConversationSessions } from '../../../lib/overdeck/conversation-liveness.js';
import { resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { runConversationSettlePass, type SettlePassResult } from '../../../lib/overdeck/conversation-settle-pass.js';
import { readConversationWork } from '../../../lib/overdeck/conversation-working.js';
import { getHarnessBehavior } from '../../../lib/runtimes/behavior.js';
import { countRunningBackgroundTasks } from './conversation/background-task-count.js';
import { isCompacting } from './conversation-compaction.js';
import { listWaitingConversationNames } from './conversation-idle-settle-service.js';

const BOOT_DELAY_MS = 45_000;
const INTERVAL_MS = 60_000;

const passWithRealDoors = (): Promise<SettlePassResult> => runConversationSettlePass({
  listLiveSessions: () => listLiveConversationSessions(),
  resolveTranscript: resolveSessionFile,
  isWorking: async (conv, transcript) => {
    const { isWorking, isKnown } = await readConversationWork(conv, transcript);
    if (!isKnown) throw new Error('its activity could not be read');
    return isWorking;
  },
  hasOpenWork: async (conv, transcript) => isCompacting(transcript)
    || (getHarnessBehavior(conv.harness).capabilities.supportsBackgroundTasks && await countRunningBackgroundTasks(transcript) > 0),
  listOpenWorkerParents,
  listWaitingNames: listWaitingConversationNames,
});

let bootTimer: ReturnType<typeof setTimeout> | null = null;
let intervalTimer: ReturnType<typeof setInterval> | null = null;
let running = false;

async function runPass(pass: () => Promise<SettlePassResult>): Promise<void> {
  if (running) return;
  running = true;
  try {
    const { woken, settled } = await pass();
    if (woken.length > 0) console.log(`[settle-pass] woke ${woken.length} conversation(s): ${woken.join(', ')}`);
    if (settled.length > 0) console.log(`[settle-pass] settled ${settled.length} conversation(s) whose pull requests finished: ${settled.join(', ')}`);
  } catch (error) {
    console.warn('[settle-pass] pass failed:', error);
  } finally {
    running = false;
  }
}

/** `pass` is a test seam. */
export function startConversationSettleService({ pass = passWithRealDoors }: { pass?: () => Promise<SettlePassResult> } = {}): void {
  if (bootTimer || intervalTimer) return;
  bootTimer = setTimeout(() => {
    bootTimer = null;
    void runPass(pass);
    intervalTimer = setInterval(() => void runPass(pass), INTERVAL_MS);
    intervalTimer.unref();
  }, BOOT_DELAY_MS);
  bootTimer.unref();
}

export function stopConversationSettleService(): void {
  if (bootTimer) clearTimeout(bootTimer);
  if (intervalTimer) clearInterval(intervalTimer);
  bootTimer = null;
  intervalTimer = null;
}
