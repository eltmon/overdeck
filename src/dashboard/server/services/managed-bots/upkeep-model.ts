/**
 * PAN-8193: one question to the model of a managed bot, for its upkeep. See docs/managed-bots/upkeep.md.
 *
 * It is a call and not an agent: `runClaudeStructured` gives it no tool, no MCP server, no hook, no setting of a project and an
 * empty folder to stand in, and it ends with its answer. So it cannot read a file, change one or write to anybody. What it may know is in
 * the prompt, and what comes back is data that the caller checks.
 *
 * It uses the model and the account the bot uses. Its receipt goes straight into the cost ledger under an agent id of its own, so
 * that the budget of the bot knows it at once.
 */
import type { ManagedBotProfile } from '@overdeck/contracts';

import { getProviderEnvForModel } from '../../../../lib/agents/provider-env.js';
import { runClaudeStructured } from '../../../../lib/background-ai/claude-structured.js';
import { calculateCost, getPricing, type AIProvider } from '../../../../lib/cost.js';
import { accountKeyFromEnv } from '../../../../lib/costs/account-key.js';
import { recordCostEventsOnce } from '../../../../lib/overdeck/cost-batch.js';
import { costArchivePath, getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { getProviderForModel } from '../../../../lib/providers.js';

export interface ManagedBotQuestion {
  readonly bot: Pick<ManagedBotProfile, 'id' | 'runtime'>;
  /** Names this one call in the cost ledger. */
  readonly agentId: string;
  readonly system: string;
  readonly prompt: string;
  readonly schema: Record<string, unknown>;
  readonly capUsd: number;
  readonly signal: AbortSignal;
}

/** The answer as the model gave it. Throws when there is none. */
export type AskManagedBotModel = (question: ManagedBotQuestion) => Promise<unknown>;

const TIMEOUT_MS = 180_000;
const numberIn = (from: Record<string, unknown>, key: string): number => (typeof from[key] === 'number' ? from[key] as number : 0);

export function askManagedBotModel(run: typeof runClaudeStructured = runClaudeStructured, now: () => number = Date.now): AskManagedBotModel {
  return async ({ bot, agentId, system, prompt, schema, capUsd, signal }) => {
    const { model } = bot.runtime;
    let env: Record<string, string> = {};
    const envelope = await run({
      model, prompt, schema, signal, timeoutMs: TIMEOUT_MS,
      extraArgs: ['--no-session-persistence', '--max-budget-usd', String(capUsd), '--system-prompt', system],
      providerEnv: async (name) => (env = await getProviderEnvForModel(name)),
    });
    const usage = (envelope['usage'] ?? {}) as Record<string, unknown>;
    const tokens = { inputTokens: numberIn(usage, 'input_tokens'), outputTokens: numberIn(usage, 'output_tokens'), cacheReadTokens: numberIn(usage, 'cache_read_input_tokens'), cacheWriteTokens: numberIn(usage, 'cache_creation_input_tokens') };
    const { name } = getProviderForModel(model);
    const provider: AIProvider = name === 'anthropic' || name === 'openai' || name === 'google' ? name : 'custom';
    const pricing = getPricing(provider, model) ?? getPricing(provider, model.slice(model.indexOf('/') + 1));
    // Claude Code knows the prices of Anthropic only. For another model its amount is a guess.
    const cost = provider === 'anthropic' && typeof envelope['total_cost_usd'] === 'number' ? envelope['total_cost_usd'] : pricing ? calculateCost(tokens, pricing) : null;
    await recordCostEventsOnce(getOverdeckDatabase(), costArchivePath(), [{
      ts: new Date(now()), issueId: null, agentId, sessionId: null, sessionType: 'background', provider: name, model,
      input: tokens.inputTokens, output: tokens.outputTokens, cacheRead: tokens.cacheReadTokens, cacheWrite: tokens.cacheWriteTokens, cost: cost ?? 0, costBasis: cost === null ? 'unknown' : null,
      requestId: `managed-bot:${agentId}`, sourceFile: null, accountKey: accountKeyFromEnv({ ...process.env, ...env }, name),
    }]);
    const structured = envelope['structured_output'];
    if (structured !== null && typeof structured === 'object') return structured;
    return JSON.parse(typeof envelope['result'] === 'string' ? envelope['result'] : '') as unknown;
  };
}
