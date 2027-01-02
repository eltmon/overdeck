/**
 * PAN-8474 WI-6 (D-8, D-9, D-12): the addresses a native tab's session refuses.
 *
 * The page's own debugger connection blocks addresses too (`applyTabBlocks` in the server's
 * navigation-policy.ts), but a worker, a service worker and a WebSocket get past it. This hook
 * sits on the Electron session, so it sees every request of the partition. A redirect is refused at
 * the answer that asks for it: with a debugger attached, which every native tab has, Electron can send
 * the next request before the answer of `onBeforeRequest` arrives. The server owns the rules and sends them as wildcard patterns; here they are only
 * compared.
 *
 * A pattern is compared with `scheme://host[:port]/` and never with the path or the query:
 * `*://10.*` must not match `https://a.test/?to=http://10.1/`. A name that passes is resolved by
 * the session and each of its addresses is compared as well. A name that does not resolve goes on,
 * because without a proxy Chromium cannot reach it either, and behind a company proxy only the
 * proxy resolves names. A partition with a SOCKS proxy skips the lookup: the other machine resolves.
 * An error in this code cancels the request.
 */
import { isIP } from "node:net";

import type { Session } from "electron";

export interface PartitionBlockRules {
  /** The server's wildcard patterns (`*` matches any text). */
  readonly patterns: readonly string[];
  /** Whether another machine resolves this partition's names (a linked host's SOCKS proxy). */
  readonly proxied: boolean;
}

/** The session parts the hook needs; a fake in tests. */
export interface BlockableSession {
  readonly resolveHost: (host: string) => Promise<{ readonly endpoints: ReadonlyArray<{ readonly address: string }> }>;
  readonly webRequest: Pick<Session["webRequest"], "onBeforeRequest" | "onHeadersReceived">;
}

const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const DEFAULT_PORTS: Readonly<Record<string, string>> = { "http:": "80", "ws:": "80", "https:": "443", "wss:": "443" };

/** One case-insensitive expression for all patterns, anchored at both ends; null for none. */
function compilePatterns(patterns: readonly string[]): RegExp | null {
  if (patterns.length === 0) return null;
  const sources = patterns.map((pattern) => pattern.split("*").map((text) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*"));
  return new RegExp(`^(?:${sources.join("|")})$`, "i");
}

/** The IPv4 address inside an IPv4-mapped IPv6 address as `URL` writes it (`::ffff:a00:1`), or null. */
function mappedIpv4(address: string): string | null {
  const groups = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (!groups) return null;
  const [high, low] = [Number.parseInt(groups[1]!, 16), Number.parseInt(groups[2]!, 16)];
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

/** An address in the one spelling the patterns use, IPv6 in brackets. */
const addressHost = (address: string) => (isIP(address) === 6 ? new URL(`http://[${address.replace(/%.*$/, "")}]/`).hostname : address);

/** Whether the patterns name this host on this port, with the default port written out as a second form. */
function namesHost(expression: RegExp, url: URL, host: string): boolean {
  const names = [host.replace(/\.+$/, "")];
  const mapped = mappedIpv4(host.replace(/^\[|\]$/g, ""));
  if (mapped !== null) names.push(mapped);
  const ports = url.port === "" ? ["", `:${DEFAULT_PORTS[url.protocol]}`] : [`:${url.port}`];
  return names.some((name) => ports.some((port) => expression.test(`${url.protocol}//${name}${port}/`)));
}

/** Installs the one `onBeforeRequest` and the one `onHeadersReceived` listener of `session`; the answer replaces their rules. */
export function installPartitionBlocks(session: BlockableSession, rules: PartitionBlockRules): (rules: PartitionBlockRules) => void {
  let expression = compilePatterns(rules.patterns);
  let proxied = rules.proxied;

  const blocked = async (rawUrl: string): Promise<boolean> => {
    if (expression === null) return false;
    const url = new URL(rawUrl);
    if (!(url.protocol in DEFAULT_PORTS)) return false;
    if (namesHost(expression, url, url.hostname)) return true;
    if (proxied || url.hostname.startsWith("[") || isIP(url.hostname) !== 0) return false;
    const resolved = await session.resolveHost(url.hostname).catch(() => null);
    return resolved?.endpoints.some(({ address }) => expression !== null && namesHost(expression, url, addressHost(address))) ?? false;
  };

  session.webRequest.onBeforeRequest((details, callback) => {
    blocked(details.url).then(
      (cancel) => callback({ cancel }),
      () => callback({ cancel: true }),
    );
  });

  session.webRequest.onHeadersReceived((details, callback) => {
    const targets = REDIRECTS.has(details.statusCode)
      ? Object.entries(details.responseHeaders ?? {}).flatMap(([name, values]) => (name.toLowerCase() === "location" ? values : []))
      : [];
    if (targets.length === 0) return callback({});
    Promise.all(targets.map(async (target) => blocked(new URL(target, details.url).href))).then(
      (answers) => callback(answers.includes(true) ? { cancel: true } : {}),
      () => callback({ cancel: true }),
    );
  });

  return (next) => {
    expression = compilePatterns(next.patterns);
    proxied = next.proxied;
  };
}
