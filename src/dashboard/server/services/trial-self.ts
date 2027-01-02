/**
 * The trial's own side of its end (PAN-8467, D-11). The Overdeck that started it asks over IPC; when that one is gone,
 * the channel closes and the trial ends by itself, with every program of it.
 */
import { trialFolder } from '../../../lib/trial/identity.js';
import { endTrialProcesses } from '../../../lib/trial/processes.js';
import { whenDashboardListening } from '../dashboard-listening.js';
import { describeSession, listLiveSessionIds, stopAgentAsOperator, stopConversationByName } from './shutdown/preview.js';

/** The two messages. Both sides send the second one: "end now", and "the person pressed End the trial". */
export const TRIAL_READY = 'trial-ready';
export const TRIAL_END = 'trial-end';

const STOP_MS = 4_000;

async function stopConversations(): Promise<void> {
  const ids = [...await listLiveSessionIds() ?? []];
  await Promise.allSettled(ids.map(async (id) => {
    const session = await describeSession(id);
    await (session.kind === 'conversation' ? stopConversationByName(session.conversationName) : stopAgentAsOperator(id));
  }));
}

/** Tells the Overdeck that started this trial. False when nobody listens. */
export function askForTrialEnd(): boolean {
  if (!process.connected) return false;
  process.send!(TRIAL_END);
  return true;
}

/** In a trial: says when it is ready and ends it when asked. `shutdown` is the normal shutdown of the server. */
export function startTrialSelf(shutdown: () => void): void {
  const folder = trialFolder();
  if (folder === null) return;
  let ending = false;
  const end = async (alone: boolean): Promise<void> => {
    if (ending) return;
    ending = true;
    await Promise.race([
      stopConversations().catch(() => console.warn('[trial] the conversations could not be stopped')),
      new Promise((resolve) => setTimeout(resolve, STOP_MS)),
    ]);
    if (alone) await endTrialProcesses(folder).catch(() => console.warn('[trial] its programs could not be ended'));
    shutdown();
  };
  process.on('message', (message) => { if (message === TRIAL_END) void end(false); });
  process.on('disconnect', () => void end(true));
  if (!process.connected) void end(true);
  else void whenDashboardListening().then(() => { if (process.connected) process.send!(TRIAL_READY); });
}
