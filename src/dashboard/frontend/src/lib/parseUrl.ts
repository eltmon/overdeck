/**
 * `URL.parse` without `URL.parse` (PAN-6051 review). `URL.parse` shipped in Safari 18 / iOS 18 and
 * Chrome 126, but the phone app installs on iOS 15 and Open on this device promises iOS 17, so code
 * the phone can reach parses through `parseUrl`. `installUrlParsePolyfill` adds `URL.parse` where
 * it is missing, for shared components the phone renders; the phone app and the `/m` shell call it
 * at start.
 */

/** The parsed URL, or null when `value` is not one (as `URL.parse` answers). */
export function parseUrl(value: string, base?: string): URL | null {
  try {
    return base === undefined ? new URL(value) : new URL(value, base);
  } catch {
    return null;
  }
}

/** Defines `URL.parse` on engines without it (iOS WebKit before 18). Safe to call more than once. */
export function installUrlParsePolyfill(target: { URL: typeof URL } = globalThis): void {
  const ctor = target.URL as typeof URL & { parse?: (value: string, base?: string) => URL | null };
  if (typeof ctor.parse === 'function') return;
  Object.defineProperty(ctor, 'parse', { value: parseUrl, writable: true, configurable: true });
}
