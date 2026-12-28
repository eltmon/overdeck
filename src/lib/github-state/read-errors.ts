/** PAN-6698, PAN-7529: why a read of the GitHub state's reader did not happen, and when to go on. */
/** Like a quota pause, it names when to go on. */
export class ReadPostponed extends Error {
  readonly until: string;

  constructor(message: string, untilMs: number) {
    super(message);
    this.until = new Date(untilMs).toISOString();
  }
}

/** Put off only because Overdeck just started. */
export class SpreadOut extends ReadPostponed {}

/** Refused by Overdeck's own budget for looks, not by GitHub. */
export const isOverBudget = (error: unknown): boolean => (error as { reason?: unknown } | null)?.reason === 'budget';

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
export const untilOf = (error: unknown): number | null => {
  const until = Date.parse((error as { until?: string } | null)?.until ?? '');
  return Number.isFinite(until) ? until : null;
};

/** GitHub gave up on the question, so a smaller one may do. A refused login or a rejected query does not get better by asking for less. */
export const TOO_BIG = /HTTP 5\d\d|something went wrong|time[d ]*out|resource limits for this query exceeded/i;
/** No answer can come before the operator signs in, so nobody waits for one. */
export const NO_LOGIN = /no gh login|HTTP 401/;
