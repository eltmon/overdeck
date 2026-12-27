import type { NormalizedDocsConfig } from '../config-yaml.js';
import type { DocsPathOverrides } from '../paths.js';
import { cutAtWordEnd } from '../memory/prompt-answer.js';
import { formatDocsQueryMarkdown, queryDocsIndex, type DocsQueryResult } from './query.js';
import {
  evaluateDocsPromptGate,
  recordDocsInjection,
  recordDocsTelemetry,
  type DocsGateReason,
  type DocsHookPayload,
} from './state.js';

export interface DocsInjectionOptions extends DocsHookPayload {
  config?: Pick<NormalizedDocsConfig, 'enabled' | 'promptInjectionEnabled' | 'trigger' | 'budget'>;
  paths?: DocsPathOverrides;
  now?: Date;
  signal?: AbortSignal;
  /** PAN-7461: the finished block is at most this long. */
  maxChars?: number;
}

export interface DocsInjectionResult {
  injected: boolean;
  context: string | null;
  reason?: DocsGateReason;
}

export async function buildDocsInjectionContext(options: DocsInjectionOptions): Promise<DocsInjectionResult> {
  try {
    if (options.signal?.aborted) return { injected: false, context: null };
    const gate = await evaluateDocsPromptGate({
      payload: {
        prompt: options.prompt,
        sessionId: options.sessionId,
        projectPath: options.projectPath,
      },
      config: options.config,
      paths: options.paths,
      now: options.now,
    });

    if (!gate.shouldInject) {
      return { injected: false, context: null, reason: gate.reason };
    }
    if (options.signal?.aborted) return { injected: false, context: null };

    const result = fitDocsResult(queryDocsIndex({
      query: options.prompt,
      config: options.config,
      indexPath: options.paths?.indexPath,
    }), options.maxChars ?? Infinity);

    if (result.results.length === 0) {
      return { injected: false, context: null };
    }
    if (options.signal?.aborted) return { injected: false, context: null };

    const injectedTokens = result.results.reduce((total, item) => total + item.tokenCount, 0);
    await recordDocsInjection({
      budgetKey: gate.budgetKey,
      tokens: injectedTokens,
      paths: options.paths,
      now: options.now,
    });
    await recordDocsTelemetry({
      queryCount: 1,
      injectedTokens,
      hit: true,
      matched: gate.matched,
      budgetKey: gate.budgetKey,
      chunkCount: result.results.length,
      paths: options.paths,
      now: options.now,
    });

    return { injected: true, context: formatDocsQueryMarkdown(result) };
  } catch {
    return { injected: false, context: null };
  }
}

/**
 * Drop the lowest-ranked excerpts until the finished block fits, then shorten the last one left. The
 * finished text is never cut: that would lose the fence and the closing tag.
 */
function fitDocsResult(result: DocsQueryResult, maxChars: number): DocsQueryResult {
  const results = [...result.results];
  const excess = () => formatDocsQueryMarkdown({ ...result, results }).length - maxChars;
  while (results.length > 1 && excess() > 0) results.pop();
  const over = excess();
  if (results.length === 0 || over <= 0) return { ...result, results };

  const [last] = results;
  const content = cutAtWordEnd(last!.content, last!.content.length - over);
  results[0] = { ...last!, content, tokenCount: Math.min(last!.tokenCount, Math.ceil(content.length / 4)) };
  return { ...result, results: content && excess() <= 0 ? results : [] };
}
