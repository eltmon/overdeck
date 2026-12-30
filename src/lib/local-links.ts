/** Links in a text for a person: none may work only on one machine (PAN-7838, `local-link-pattern.ts`). */
import { isLoopbackHost } from './anywhere/routes.js';

export { hasLocalLink, localLinkRefusal } from './local-link-pattern.js';

const PUBLIC_ADDRESS_MAX_LENGTH = 2048;

/** The address of a page that a person opens in their own browser, on any device. Query and hash stay. */
export function publicAddress(value: unknown): { ok: true; url: string } | { ok: false; error: string } {
  const refuse = (error: string) => ({ ok: false as const, error });
  const raw = typeof value === 'string' ? value.trim() : '';
  if (raw === '' || raw.length > PUBLIC_ADDRESS_MAX_LENGTH) return refuse(`url must be an http or https address of at most ${PUBLIC_ADDRESS_MAX_LENGTH} characters`);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return refuse('url must be a full http or https address');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return refuse('url must be an http or https address');
  if (parsed.username !== '' || parsed.password !== '') return refuse('url must not hold a user name or a password');
  const host = parsed.hostname.replace(/\.$/, '');
  if (isLoopbackHost(host) || host === '0.0.0.0') return refuse("url must be a public address: a link to localhost does not work in the person's own browser");
  return { ok: true, url: raw };
}
