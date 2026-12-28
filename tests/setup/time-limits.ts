/** PAN-7760: how long a test and a hook may take that set no limit of their own. A CI machine can be 4 to 6 times slower. */
export const LIMIT_MS = 5_000;

/** One more than 20 s, which many tests set themselves: so the list of slow tests knows the limit that nobody chose. */
export const CI_LIMIT_MS = 20_001;

/** What the list of slow tests measures against: the limit of here, so that the longer one of CI hides no test. */
export function limitToMeasure(limitMs: number): number {
  return limitMs === CI_LIMIT_MS ? LIMIT_MS : limitMs;
}
