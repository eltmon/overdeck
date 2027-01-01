/**
 * Whether a CLIProxy that does not run is a problem (PAN-8132). CLIProxy carries GPT models of a ChatGPT
 * sign-in to Claude Code. Without such a model nothing is down, so the page shows no warning and the
 * watchdog downloads nothing.
 */
import { readdir } from 'node:fs/promises';

import { listConfiguredModels } from '../../../lib/claude-code/requirements.js';
import { getCliproxyAuthDir, isCliproxyInstalled } from '../../../lib/cliproxy.js';
import { loadConfigSync } from '../../../lib/config-yaml.js';
import { getOpenAIAuthStatus } from '../../../lib/openai-auth.js';
import { listConversations } from '../../../lib/overdeck/conversations.js';
import { getBuiltInDefaultHarness, getProviderForModel } from '../../../lib/providers.js';
import { conversationRoute } from './plan-usage-affected.js';

/** The accounts that Overdeck itself copies into the pool. */
const OWN_POOL_FILES: ReadonlySet<string> = new Set(['codex-primary.json', 'gemini-primary.json']);

async function poolHoldsUserAccount(): Promise<boolean> {
  try {
    return (await readdir(getCliproxyAuthDir())).some((name) => name.endsWith('.json') && !OWN_POOL_FILES.has(name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function configuredModelUsesIt(): boolean {
  const { config } = loadConfigSync();
  return listConfiguredModels(config).some(({ model, sources }) => {
    // Title and compaction calls always run in Claude Code; every other model runs on the harness of its provider.
    if (sources.some((source) => source.startsWith('conversations.')) && conversationRoute({ harness: 'claude-code', model }) === 'codex-cliproxy') return true;
    let provider: ReturnType<typeof getProviderForModel>['name'];
    try {
      provider = getProviderForModel(model).name;
    } catch {
      return false; // An unknown model id goes nowhere.
    }
    const harness = config.providerHarnesses?.[provider] ?? getBuiltInDefaultHarness(provider);
    return conversationRoute({ harness, model }) === 'codex-cliproxy';
  });
}

/** True also when the check itself fails: a false warning is better than none. */
export async function cliproxyNeeded(): Promise<boolean> {
  try {
    // On Windows the first launch that needs CLIProxy loads it, so until then nothing is down.
    if (process.platform === 'win32' && !isCliproxyInstalled()) return false;
    if (await poolHoldsUserAccount()) return true;
    if (!(await getOpenAIAuthStatus()).loggedIn) return false;
    return configuredModelUsesIt() || listConversations().some((conv) => conversationRoute(conv) === 'codex-cliproxy');
  } catch (error) {
    console.warn(`[cliproxy] could not tell whether a model needs CLIProxy: ${error instanceof Error ? error.message : String(error)}`);
    return true;
  }
}
