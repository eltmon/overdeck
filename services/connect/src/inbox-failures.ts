/**
 * PAN-5701: wrong-secret inbox requests per client address, in one account's Directory object.
 * Past INBOX_FAILURES_PER_MINUTE wrong secrets in a minute an address gets 429 instead of 404 for
 * further wrong secrets; a request with a valid secret is never limited here. In memory: it resets
 * when the object is evicted, which is acceptable for a rate limit. IPv6 is keyed by /64, because a
 * single client usually holds a whole /64.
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

/** The limiter key for a client IP: an IPv4 (or IPv4-mapped) address as is, an IPv6 address by its /64 prefix. */
export function inboxClientKey(ip: string): string {
  // An IPv4-mapped address (::ffff:203.0.113.9) is keyed as its IPv4 address, not by the shared ::/64.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped?.[1]) return mapped[1];
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail !== undefined && tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}
