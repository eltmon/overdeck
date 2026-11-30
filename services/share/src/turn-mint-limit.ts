/**
 * PAN-5701: a per-caller cap on TURN credential mints. Each mint is a fresh
 * one-hour Cloudflare TURN credential, and a client needs about one per
 * connection, so more than `max` mints per `windowMs` for one caller is
 * refused. In memory per Durable Object instance: it resets when the object
 * hibernates, which is fine for stopping bulk minting.
 */
export const TURN_MINTS_PER_WINDOW = 6;
export const TURN_MINT_WINDOW_MS = 10 * 60 * 1000;

export class TurnMintLimiter<K> {
  private readonly mints = new Map<K, number[]>();

  constructor(private readonly max = TURN_MINTS_PER_WINDOW, private readonly windowMs = TURN_MINT_WINDOW_MS) {}

  /** Records a mint for `key` and returns true, or returns false when `key` is over the cap. */
  allow(key: K, now: number): boolean {
    const recent = (this.mints.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (recent.length >= this.max) {
      this.mints.set(key, recent);
      return false;
    }
    recent.push(now);
    this.mints.set(key, recent);
    return true;
  }

  /** Forgets a caller, for example when its socket closes. */
  forget(key: K): void {
    this.mints.delete(key);
  }
}
