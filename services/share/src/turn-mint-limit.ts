/**
 * PAN-5701: the TURN credential mint cap for Shared Sessions, keyed by GitHub user through the
 * `TURN_MINT_LIMIT` rate-limit binding, so it holds across rooms and Durable Object evictions.
 * Unbound (local runs) or a binding error allows the mint (fail open: a relay outage is worse).
 */
export async function turnMintAllowed(limiter: RateLimit | undefined, githubId: number): Promise<boolean> {
  if (!limiter) return true;
  try {
    return (await limiter.limit({ key: `gh:${githubId}` })).success;
  } catch {
    return true;
  }
}
