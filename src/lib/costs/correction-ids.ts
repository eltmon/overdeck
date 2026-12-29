/**
 * The request ids of entries that correct earlier ones and are no call of their own (PAN-7459, PAN-7898).
 * The archive says it in the field `correction`; cost_events has only the id. Leaf module: imports nothing.
 */
export const CACHE_TTL_ID_PREFIX = 'cache-ttl:';
const LATE_USAGE_SUFFIX = '#late';
const REMOVED_SUFFIX = '#removed';

export const lateUsageId = (requestId: string) => `${requestId}${LATE_USAGE_SUFFIX}`;
export const removedId = (requestId: string) => `${requestId}${REMOVED_SUFFIX}`;

const endsWith = (suffix: string) => `substr(request_id, -${suffix.length}) = '${suffix}'`;

/**
 * SQL over cost_events: the number of calls among the rows, without the corrections. A call to an advisor is a call; one that
 * was taken out again is none, because its opposite entry counts -1 (PAN-7918).
 */
export const CALLS_SQL = `SUM(CASE WHEN substr(request_id, 1, ${CACHE_TTL_ID_PREFIX.length}) = '${CACHE_TTL_ID_PREFIX}' `
  + `OR ${endsWith(LATE_USAGE_SUFFIX)} OR ${endsWith(LATE_USAGE_SUFFIX + REMOVED_SUFFIX)} THEN 0 `
  + `WHEN ${endsWith(REMOVED_SUFFIX)} THEN -1 ELSE 1 END)`;
