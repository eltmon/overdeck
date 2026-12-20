/**
 * Makes a new GitHub App work without a dashboard restart (PAN-6896 WI-10, FR-9).
 *
 * Runs after the App's files are written and again after its installation is found: it starts the
 * webhook relay and drops what this process remembers about the App that was, or was not, there
 * before. A step that fails is logged, and the other steps still run.
 */

import { resetAppBotLoginCache } from '../../../lib/github-app.js';
import { collectGitHubIdentities } from '../../../lib/github-repo-identity.js';
import { startSmeeProcess } from '../../../lib/smee.js';
import { forgetWebhookSecret } from '../routes/webhooks.js';

const STEPS: ReadonlyArray<readonly [name: string, run: () => unknown]> = [
  ['read the new webhook secret', () => forgetWebhookSecret()],
  ['start the webhook relay', () => startSmeeProcess()],
  ['read the new bot name', () => resetAppBotLoginCache()],
  ['refresh who acts on each repository', () => collectGitHubIdentities({ fresh: true })],
];

export async function activateGitHubApp(): Promise<void> {
  for (const [name, run] of STEPS) {
    try {
      await run();
    } catch (error) {
      console.warn(`[github-app] could not ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
