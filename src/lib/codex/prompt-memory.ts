/**
 * Per-turn memory for Codex app-server turns (PAN-5359). The host asks the
 * dashboard's `/api/memory/inject` (the same route the Claude hooks call, so
 * identity, briefing, docs and rag-runs logging are shared) and wraps the
 * answer in front of the prompt. Fails open: any miss returns the prompt.
 */
import { getDashboardLoopbackApiUrl } from '../config.js';
import { getInternalToken, INTERNAL_TOKEN_HEADER } from '../internal-token.js';
import { dashboardAuthHeaders, isIsolatedAgentContext } from '../dashboard-client/agent-credential.js';
import type { AppServerMessage } from './app-server-manager.js';
import { wrapCodexTurnContext } from '../codex-rollout-message.js';
import { CODEX_PROMPT_MEMORY_TIMEOUT_MS } from './thread-open-limits.js';

export interface CodexPromptMemoryInput {
  prompt: string;
  agentId: string;
  sessionId: string;
  conversation?: string;
  /** The thread was compacted since the last answered request, so the facts it had are gone. */
  compacted?: boolean;
}

export interface CodexPromptMemoryDeps {
  fetchImpl?: typeof fetch;
  token?: () => string | null;
  baseUrl?: () => string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Called when the dashboard answered OK, also with an empty context. */
  onAnswer?: () => void;
}

export interface CodexPromptMemoryResult {
  text: string;
  contextChars: number;
}

/** PAN-5754: the agent token when isolated (never internal-token there); else the internal token, or null to skip. */
function promptMemoryAuthHeaders(deps: CodexPromptMemoryDeps, env: NodeJS.ProcessEnv): Record<string, string> | null {
  if (!deps.token && isIsolatedAgentContext(env)) {
    try {
      return dashboardAuthHeaders(env);
    } catch {
      return null;
    }
  }
  const token = (deps.token ?? getInternalToken)();
  return token ? { [INTERNAL_TOKEN_HEADER]: token } : null;
}

export async function applyCodexPromptMemory(
  input: CodexPromptMemoryInput,
  deps: CodexPromptMemoryDeps = {},
): Promise<CodexPromptMemoryResult> {
  const unchanged = { text: input.prompt, contextChars: 0 };
  const env = deps.env ?? process.env;
  if (!input.prompt.trim() || env.OVERDECK_BARE_CONTEXT === '1') return unchanged;
  const authHeaders = promptMemoryAuthHeaders(deps, env);
  if (!authHeaders) return unchanged;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? CODEX_PROMPT_MEMORY_TIMEOUT_MS);
  try {
    const baseUrl = deps.baseUrl ? deps.baseUrl() : (env.OVERDECK_DASHBOARD_URL || getDashboardLoopbackApiUrl());
    const response = await (deps.fetchImpl ?? fetch)(`${baseUrl}/api/memory/inject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        prompt: input.prompt,
        sessionId: input.sessionId,
        agentId: input.agentId,
        ...(input.conversation ? { conversation: input.conversation } : {}),
        ...(input.compacted ? { compacted: true } : {}),
      }),
      signal: controller.signal,
    });
    if (!response.ok) return unchanged;
    const body = await response.json().catch(() => null) as { ok?: unknown; context?: unknown } | null;
    if (body?.ok !== true || typeof body.context !== 'string') return unchanged;
    deps.onAnswer?.();
    const text = wrapCodexTurnContext(body.context, input.prompt);
    return text ? { text, contextChars: body.context.length } : unchanged;
  } catch {
    return unchanged;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Memory for the turns of one owner thread (PAN-7461). The dashboard sends a fact once per session, and
 * Codex has no SessionStart hook to report a compaction. So `observe` takes the owner thread's
 * notifications, and each request says `compacted` until the dashboard has answered one.
 */
export function createCodexTurnMemory(deps: CodexPromptMemoryDeps = {}) {
  let compactions = 0;
  let reported = 0;
  return {
    observe(message: AppServerMessage): void {
      const item = (message.params as { item?: { type?: unknown } } | undefined)?.item;
      const isCompaction = message.method === 'thread/compacted'
        || (message.method === 'item/completed' && item?.type === 'contextCompaction');
      if (isCompaction) compactions += 1;
    },
    apply(input: CodexPromptMemoryInput): Promise<CodexPromptMemoryResult> {
      const seen = compactions;
      return applyCodexPromptMemory(
        { ...input, compacted: seen > reported },
        { ...deps, onAnswer: () => { reported = seen; } },
      );
    },
  };
}
