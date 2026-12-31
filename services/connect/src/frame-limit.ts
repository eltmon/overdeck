/**
 * PAN-8155: the directory message cap, counted by the `FRAME_LIMIT` rate-limit binding per device. The
 * limit (wrangler.jsonc) sits above a returning machine, which acknowledges up to 500 held events and
 * opens up to 15 connections. Unbound (local runs) or a binding error allows the message.
 * The share Worker has the same function (services/share/src/frame-limit.ts); the two share no code.
 */
export async function frameAllowed(limiter: RateLimit | undefined, key: string): Promise<boolean> {
  if (!limiter) return true;
  try {
    return (await limiter.limit({ key })).success;
  } catch {
    return true;
  }
}
