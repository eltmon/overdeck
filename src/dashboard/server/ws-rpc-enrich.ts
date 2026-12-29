/**
 * Session enrichment RPC handler (PAN-457).
 *
 * `enrichRpcHandlers` is spread into `PanRpcGroup.of({...})` in ws-rpc.ts.
 */
import { Effect } from 'effect';
import { PanRpcError, PanRpcGroup, WS_METHODS, type EnrichCompleteEvent, type EnrichProgressEvent } from '@overdeck/contracts';
import { getConversationsConfig, type RuntimeConversationsConfig } from '../../lib/config-yaml.js';
import { CostThresholdError } from '../../lib/conversations/enrichment/index.js';
import type { ConversationFilter } from '../../lib/overdeck/discovered-sessions.js';
import { runDashboardDbJob } from './services/dashboard-db-task.js';
import type { EventStoreServiceShape } from './services/domain-services.js';

type EnrichSessionsRpcInput = {
  readonly level?: number;
  readonly ids?: readonly number[];
  readonly filter?: Readonly<ConversationFilter>;
  readonly limit?: number;
  readonly model?: string;
  readonly customPrompt?: string;
  readonly upgrade?: boolean;
  readonly confirmed?: boolean;
  readonly force?: boolean;
  readonly fullTranscript?: boolean;
};

export function buildEnrichSessionsJobPayload(input: EnrichSessionsRpcInput, config: RuntimeConversationsConfig) {
  return {
    tier: input.level,
    sessionIds: input.ids,
    filter: input.filter,
    limit: input.limit,
    maxParallel: config.enrichment.maxParallel,
    modelOverride: input.model,
    promptSuffix: input.customPrompt,
    fullTranscript: input.fullTranscript,
    skipAlreadyEnriched: input.upgrade !== true,
    force: input.confirmed === true || input.force === true,
    config,
  };
}

/** The one error shape of pan.enrichSessions; the page reads the estimate out of the COST_THRESHOLD code. */
function toEnrichRpcError(cause: unknown): PanRpcError {
  return new PanRpcError({
    message: cause instanceof Error ? cause.message : String(cause),
    code: cause instanceof CostThresholdError
      ? `COST_THRESHOLD:${cause.estimatedCost}:${cause.threshold}:${cause.sessionCount}`
      : 'ENRICH_SESSIONS_FAILED',
  });
}

export const enrichRpcHandlers = (eventStore: Pick<EventStoreServiceShape, 'appendAsync'>) => ({
  [WS_METHODS.enrichSessions]: (input) =>
    getConversationsConfig().pipe(
      Effect.mapError(toEnrichRpcError),
      Effect.flatMap((config) => Effect.tryPromise({
        try: async () => {
          const result = await runDashboardDbJob<{
            enriched: number;
            errors: number;
            estimatedCost: number;
            actualCost: number | null;
            durationMs: number;
          }>('enrichSessions', buildEnrichSessionsJobPayload(input as EnrichSessionsRpcInput, config), async (rawProgress) => {
            const progress = rawProgress as {
              session?: { sessionId: number; tier: number; model: string; cost?: number; success: boolean; error?: string };
            };
            if (!progress.session) return;
            const { session } = progress;
            await Effect.runPromise(eventStore.appendAsync({
              type: 'enrich.progress',
              timestamp: new Date().toISOString(),
              payload: {
                sessionId: session.sessionId,
                level: session.tier,
                model: session.model,
                cost: session.cost ?? 0,
                success: session.success,
                error: session.error,
              },
            } as EnrichProgressEvent));
          });
          const processed = result.enriched + result.errors;
          await Effect.runPromise(eventStore.appendAsync({
            type: 'enrich.complete',
            timestamp: new Date().toISOString(),
            payload: { processed, totalCost: result.actualCost ?? result.estimatedCost, failures: result.errors, durationMs: result.durationMs },
          } as EnrichCompleteEvent));
          return { processed, totalCost: result.actualCost ?? result.estimatedCost, failures: result.errors };
        },
        catch: toEnrichRpcError,
      })),
    ),
}) satisfies Pick<Parameters<typeof PanRpcGroup.of>[0], typeof WS_METHODS.enrichSessions>;
