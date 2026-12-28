/**
 * What each run of the browser tests does once: it ends the tmux servers that a killed run left (PAN-7768), before and after
 * itself, and names them. Outside CI it waits in the queue of the gates between the two (`playwright-gate-admission.ts`).
 */
import playwrightGateAdmission, { type PlaywrightConfigLike } from './playwright-gate-admission.js';
import { endLeftTmuxServers } from './helpers/test-tmux-servers.js';

function endAndName(when: string): void {
  const ended = endLeftTmuxServers();
  if (ended.length > 0) console.error(`[test-tmux] ${when}: ended ${ended.length} tmux server(s) of a browser test that was killed: ${ended.join(', ')}`);
}

export default async function playwrightGlobalSetup(config: PlaywrightConfigLike): Promise<() => Promise<void>> {
  endAndName('before the run');
  const release = process.env.CI ? undefined : await playwrightGateAdmission(config);
  return async () => {
    try {
      await release?.();
    } finally {
      endAndName('after the run');
    }
  };
}
