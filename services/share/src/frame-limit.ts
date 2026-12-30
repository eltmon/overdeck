/**
 * PAN-8155: the room message cap for Shared Sessions, counted by the `FRAME_LIMIT` rate-limit binding
 * per GitHub user, so it holds across rooms and Durable Object evictions. Each ICE candidate is one
 * message; the limit (wrangler.jsonc) sits above a host that restarts with 50 viewers.
 * Unbound (local runs) or a binding error allows the message, like `turnMintAllowed`.
 */
export async function frameAllowed(limiter: RateLimit | undefined, key: string): Promise<boolean> {
  if (!limiter) return true;
  try {
    return (await limiter.limit({ key })).success;
  } catch {
    return true;
  }
}
