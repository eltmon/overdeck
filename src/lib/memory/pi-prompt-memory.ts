import type { MemoryIdentity } from '@overdeck/contracts';
import { readSessionDelivery, recordSessionDelivery } from '../briefing-freshness.js';
import { composePromptAnswer } from './prompt-answer.js';

/**
 * Memory in front of a Pi prompt (PAN-1546). A conversation also gets the knowledge index once
 * (PAN-7461); an agent has it from its spawn prompt. Facts may repeat, because Pi does not tell
 * Overdeck about a compaction. Any failure returns the prompt unchanged.
 *
 * The caller passes the import of `injection.js`: importing it here would put this file in a cycle.
 */
export async function withPiMemory(
  loadMemory: () => Promise<Pick<typeof import('./injection.js'), 'injectPromptTimeMemory' | 'loadSessionKnowledge'>>,
  prompt: string,
  identity: MemoryIdentity,
  isConversation: boolean,
): Promise<string> {
  try {
    const { injectPromptTimeMemory, loadSessionKnowledge } = await loadMemory();
    const result = await injectPromptTimeMemory({ prompt, identity, surface: 'user-prompt' });
    const sendKnowledge = isConversation
      && result.status !== 'skipped'
      && !(await readSessionDelivery(identity.sessionId)).knowledgeSent;
    const context = await composePromptAnswer({
      memory: result.context,
      warning: null,
      appendBriefing: async (text) => text,
      loadKnowledge: sendKnowledge ? (maxChars) => loadSessionKnowledge(identity, maxChars) : null,
      buildDocs: null,
    });
    if (sendKnowledge) await recordSessionDelivery(identity.sessionId, { knowledge: true });
    if (context) return `${context}\n\n---\n\n${prompt}`;
  } catch (error) {
    console.warn(`[agents] Prompt-time memory injection failed for ${identity.runId}:`, error instanceof Error ? error.message : String(error));
  }
  return prompt;
}
