/**
 * plan-usage/source-url.ts — the hub and HTTP quota source URL rule (PAN-6055, D-7).
 *
 * A source URL must parse and carry no user name or password. By default it
 * uses `https:`, because the source's token would cross the network in clear
 * text. `http:` is accepted for a loopback host (`localhost`, `127.0.0.0/8`,
 * `::1`) and a Tailscale name (`*.ts.net`, whose link Tailscale encrypts). A
 * warning instead of a refusal for the home network is not built yet. The returned URL is
 * normalized (no trailing `/` on a bare origin) so a hub's API paths can be appended to it.
 *
 * The other D-7 limits (at most 10 sources; a hub URL that is the local
 * CLIProxy) are applied where sources are added: the config reader keeps the
 * first 10 and the sources route refuses the local CLIProxy.
 */

export type SourceUrlCheck = { ok: true; url: string } | { ok: false; error: string };

function isPrivateHttpHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host === '[::1]' || host === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  return host.endsWith('.ts.net');
}

export function validateSourceUrl(raw: unknown): SourceUrlCheck {
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: false, error: 'Enter a URL' };
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, error: 'Not a valid URL' };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, error: 'Put the token in the token field, not in the URL' };
  }
  if (url.protocol === 'http:') {
    if (!isPrivateHttpHost(url.hostname)) {
      return { ok: false, error: 'Use https, or http only for localhost or a Tailscale (.ts.net) host' };
    }
  } else if (url.protocol !== 'https:') {
    return { ok: false, error: 'Use an https URL' };
  }
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
  return { ok: true, url: `${url.origin}${path}${url.search}` };
}
