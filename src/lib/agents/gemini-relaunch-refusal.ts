import { googleHarnessRefusal } from '../harness-policy.js';
import type { RuntimeName } from '../runtimes/types.js';

/**
 * PAN-7431: why a stored agent may not relaunch, or null. An agent that ran
 * Gemini on another harness is never moved to Antigravity silently; the text
 * names the command that starts it again there. No recorded harness means
 * Claude Code.
 */
export function geminiRelaunchRefusal(issueId: string, harness: RuntimeName | undefined, model: string | undefined): string | null {
  const refusal = model ? googleHarnessRefusal(harness ?? 'claude-code', model) : null;
  return refusal && `${refusal} Start it again on Antigravity: pan start ${issueId} --fresh --harness antigravity.`;
}
