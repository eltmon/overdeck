/**
 * Is a URL on the machine's own loopback? (PAN-6051 D-10, D-11.) The phone's system browser
 * cannot reach the machine's `localhost`, so loopback links open in the Overdeck browser or, with
 * Open on this device, in the phone's native WebView. `0.0.0.0` counts: dev servers print it and
 * browsers treat it as `localhost`.
 */
import { parseUrl } from '../../../lib/parseUrl';

export function isLoopbackUrl(value: string): boolean {
  const url = parseUrl(value);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return false;
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '[::1]' || host === '0.0.0.0') return true;
  return /^127(?:\.\d{1,3}){3}$/.test(host);
}
