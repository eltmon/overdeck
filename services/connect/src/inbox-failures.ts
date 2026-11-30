/**
 * PAN-5701: wrong-secret inbox requests per client IP, in one account's Directory object. Past
 * INBOX_FAILURES_PER_MINUTE in a minute an IP gets 429 before any lookup. In memory: it resets when
 * the object is evicted, which is fine for a rate limit. A Workers rate-limit binding cannot do
 * this without also counting good deliveries, which share GitHub's IPs.
 */
export const INBOX_FAILURES_PER_MINUTE = 30;
const WINDOW_MS = 60_000;
const MAX_TRACKED_IPS = 1_000;

export class InboxFailureWindow {
  private readonly failures = new Map<string, number[]>();

  /** True when `ip` is over the limit now. */
  blocked(ip: string, now: number): boolean {
    const recent = (this.failures.get(ip) ?? []).filter((at) => now - at < WINDOW_MS);
    if (recent.length === 0) this.failures.delete(ip);
    else this.failures.set(ip, recent);
    return recent.length >= INBOX_FAILURES_PER_MINUTE;
  }

  /** Records one wrong-secret request from `ip`. */
  record(ip: string, now: number): void {
    if (!this.failures.has(ip) && this.failures.size >= MAX_TRACKED_IPS) {
      const oldest = this.failures.keys().next().value;
      if (oldest !== undefined) this.failures.delete(oldest);
    }
    this.failures.set(ip, [...(this.failures.get(ip) ?? []), now]);
  }
}
