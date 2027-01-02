/**
 * The CLIProxy check of an agent launch. A GPT model on the ChatGPT sign-in reaches OpenAI through the local
 * CLIProxyAPI sidecar, so it must run before the agent starts.
 *
 * On Linux and macOS this only checks: the dashboard starts and supervises the sidecar. On Windows the first
 * such launch downloads and starts it (`ensureCliproxyForModel`, PAN-8131).
 */
import { openAiRoute } from '../openai-route.js';
import { getProviderForModel } from '../providers.js';
import type { RuntimeName } from '../runtimes/types.js';
import { getProviderAuthMode } from './runtime-command.js';

export async function assertCliproxyReadyForModel(model: string, launch: 'role run' | 'agent', harness?: RuntimeName): Promise<void> {
  if (getProviderForModel(model).name !== 'openai' || (await getProviderAuthMode(model)) !== 'subscription') return;
  // PAN-8535: a tool on its own ChatGPT login does not go through CLIProxy.
  if ((await openAiRoute(model, harness)).kind === 'own-login') return;
  const { ensureCliproxyForModel, isCliproxyRunning } = await import('../cliproxy.js');
  await ensureCliproxyForModel();
  if (await isCliproxyRunning()) return;
  throw new Error(
    `CLIProxyAPI sidecar is not running. GPT subscription ${launch}s route through `
    + 'a local cliproxy process managed by `pan up`. Run `pan up` (or restart the '
    + `dashboard) before spawning a GPT ${launch}.`,
  );
}
