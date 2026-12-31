/**
 * Normalizes a cost event into the `events.jsonl` archive record shape.
 *
 * Moved out of `infra.ts` (PAN-6056) so that file stays under its size limit.
 */
export function toCostArchiveEvent(event: Record<string, unknown>): Record<string, unknown> {
  const ts = event.ts instanceof Date
    ? event.ts.toISOString()
    : typeof event.ts === 'string'
      ? event.ts
      : new Date().toISOString();

  return {
    ts,
    type: 'cost',
    agentId: typeof event.agentId === 'string' ? event.agentId : 'unknown',
    issueId: typeof event.issueId === 'string' ? event.issueId : 'UNKNOWN',
    sessionType: typeof event.sessionType === 'string' ? event.sessionType : 'unknown',
    provider: typeof event.provider === 'string' ? event.provider : 'unknown',
    model: typeof event.model === 'string' ? event.model : 'unknown',
    input: typeof event.input === 'number' ? event.input : 0,
    output: typeof event.output === 'number' ? event.output : 0,
    cacheRead: typeof event.cacheRead === 'number' ? event.cacheRead : 0,
    cacheWrite: typeof event.cacheWrite === 'number' ? event.cacheWrite : 0,
    cost: typeof event.cost === 'number' ? event.cost : 0,
    ...(typeof event.requestId === 'string' ? { requestId: event.requestId } : {}),
    ...(typeof event.sessionId === 'string' ? { sessionId: event.sessionId } : {}),
    ...(typeof event.sourceFile === 'string' ? { source: event.sourceFile } : {}),
    ...(Array.isArray(event.warnings) ? { warnings: event.warnings } : {}),
    ...(typeof event.effort === 'string' ? { effort: event.effort } : {}),
    ...(typeof event.accountKey === 'string' ? { accountKey: event.accountKey } : {}),
    ...(typeof event.cacheWrite1h === 'number' ? { cacheWrite1h: event.cacheWrite1h } : {}),
    ...(typeof event.contextTokens === 'number' ? { contextTokens: event.contextTokens } : {}),
    ...(typeof event.costBasis === 'string' ? { costBasis: event.costBasis } : {}),
    ...(typeof event.correction === 'string' ? { correction: event.correction } : {}),
    ...(typeof event.cacheWriteKnown === 'number' ? { cacheWriteKnown: event.cacheWriteKnown } : {}),
  };
}
