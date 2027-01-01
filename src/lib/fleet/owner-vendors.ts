/**
 * The vendors whose write access can belong to one agent (PAN-8213), each with one id whatever somebody calls it.
 *
 * A server is known by its address first. What a project calls it counts too, when that is the name of a known vendor, so
 * neither another name for the same address nor a proxy with the vendor's name is a way around the owner. A vendor that is
 * not in the list has the domain of its address as its id. A server whose address says nothing has its own name.
 *
 * Pure functions: nothing here reads a file, a table or a credential store.
 */
import { createHash } from 'node:crypto';

import { getDomain } from 'tldts';

import { normalizeTag } from './tags-catalog.js';

interface KnownVendor {
  readonly label: string;
  readonly aliases: readonly string[];
  /** Registrable domains. */
  readonly domains: readonly string[];
}

const KNOWN: Readonly<Record<string, KnownVendor>> = {
  atlassian: { label: 'Atlassian', aliases: ['jira', 'confluence', 'bitbucket'], domains: ['atlassian.net', 'atlassian.com', 'bitbucket.org'] },
  aws: { label: 'AWS', aliases: ['amazon'], domains: ['amazonaws.com', 'amazon.com'] },
  cloudflare: { label: 'Cloudflare', aliases: ['cf', 'wrangler'], domains: ['cloudflare.com'] },
  fly: { label: 'Fly', aliases: ['flyio', 'flyctl'], domains: ['fly.io', 'machines.dev'] },
  github: { label: 'GitHub', aliases: ['gh', 'github-mcp'], domains: ['github.com', 'githubcopilot.com', 'ghcr.io'] },
  gitlab: { label: 'GitLab', aliases: ['glab'], domains: ['gitlab.com'] },
  google: { label: 'Google', aliases: ['gmail', 'gcloud', 'gcp', 'google-calendar', 'google-chat', 'google-docs', 'google-drive', 'google-sheets', 'google-workspace'], domains: ['google.com', 'googleapis.com'] },
  linear: { label: 'Linear', aliases: [], domains: ['linear.app'] },
  notion: { label: 'Notion', aliases: [], domains: ['notion.so', 'notion.com'] },
  npm: { label: 'npm', aliases: ['npmjs'], domains: ['npmjs.com', 'npmjs.org'] },
  sentry: { label: 'Sentry', aliases: [], domains: ['sentry.io', 'sentry.dev'] },
  slack: { label: 'Slack', aliases: [], domains: ['slack.com'] },
  stripe: { label: 'Stripe', aliases: [], domains: ['stripe.com'] },
  vercel: { label: 'Vercel', aliases: [], domains: ['vercel.com'] },
};

/** `write:` in front of it still fits into a tag. */
const VENDOR_MAX = 58;
const BY_NAME = new Map(Object.entries(KNOWN).flatMap(([id, { aliases }]) => [id, ...aliases].map((name) => [name, id] as const)));
const BY_DOMAIN = new Map(Object.entries(KNOWN).flatMap(([id, { domains }]) => domains.map((domain) => [domain, id] as const)));

export const vendorLabel = (vendor: string): string => (Object.hasOwn(KNOWN, vendor) ? KNOWN[vendor]!.label : vendor);

/** Every word that stands for a vendor in the name of a variable, a server or a tool. */
export function vendorWords(vendor: string): string[] {
  const words = Object.hasOwn(KNOWN, vendor) ? [vendor, ...KNOWN[vendor]!.aliases] : [vendor.split('.')[0]!];
  return [...new Set(words.map((word) => word.toUpperCase().replace(/[^A-Z0-9]+/g, '_')))];
}

/** The vendor behind a host name, or null for one without a domain, such as `localhost`. */
function vendorOfHost(host: string): string | null {
  const domain = getDomain(host);
  if (domain === null) return null;
  return BY_DOMAIN.get(domain) ?? domain;
}

const hostOf = (address: string): string | null => (URL.canParse(address) ? new URL(address).hostname : null);

/** The one id of a vendor, from its id, an alias, a domain or an address. Null when the text names none. */
export function canonicalVendor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim().toLowerCase();
  const host = hostOf(text) ?? (text.includes('.') ? text : null);
  const vendor = (host === null ? null : vendorOfHost(host)) ?? normalizeTag(text);
  if (vendor === null || vendor.includes(':') || vendor.length > VENDOR_MAX || normalizeTag(vendor) !== vendor) return null;
  return BY_NAME.get(vendor) ?? vendor;
}

/**
 * The vendor behind a toolkit of Composio, which writes its names in one word: `googlecalendar`, `slackbot` (PAN-8197). A name that
 * begins as a known vendor counts as that vendor.
 */
export function vendorOfToolkit(slug: string): string | null {
  const name = slug.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const known = [...BY_NAME].filter(([word]) => word.length > 3 && name.startsWith(word.replaceAll('-', ''))).sort(([a], [b]) => b.length - a.length)[0];
  return known?.[1] ?? canonicalVendor(name);
}

/** Services that pass calls on to other vendors. What one of them can reach says neither its address nor its name. */
const GATEWAYS: ReadonlySet<string> = new Set(['composio', 'composio.dev']);
export const isVendorGateway = (vendor: string): boolean => GATEWAYS.has(vendor);

/** Every vendor that a connected server can stand for: by its address, and by its name when that is a known one. */
export function vendorsOfServer({ name, url }: { readonly name: string; readonly url: string | null }): string[] {
  const byAddress = url === null ? null : canonicalVendor(hostOf(url));
  const byName = canonicalVendor(name);
  const known = byName !== null && Object.hasOwn(KNOWN, byName);
  return [...new Set([byAddress, known || byAddress === null ? byName : null].filter((vendor): vendor is string => vendor !== null))].sort();
}

/** The vendors that a name such as `GITHUB_TOKEN` or `Jira (work)` names, in one word or in two. */
export function vendorsNamedIn(text: string): string[] {
  const words = text.toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean);
  const names = [...words, ...words.slice(1).map((word, index) => `${words[index]}-${word}`)];
  return [...new Set(names.map((name) => canonicalVendor(name)).filter((vendor): vendor is string => vendor !== null))].sort();
}

/** What a header, a parameter or a variable that holds a credential has in its name. */
export const CREDENTIAL_WORDS = ['AUTH', 'KEY', 'TOKEN', 'SECRET', 'COOKIE', 'PASS', 'SESSION', 'SIGNATURE', 'CREDENTIAL', 'WEBHOOK'] as const;
const HOLDS_CREDENTIAL = new RegExp(CREDENTIAL_WORDS.join('|'), 'i');

/** The credentials themselves, without the word of their scheme: `Bearer x` and `token x` are one key. */
export function credentialsOfServer({ url, headers }: { readonly url: string; readonly headers: Readonly<Record<string, string>> }): string[] {
  const values = [...Object.entries(headers), ...(URL.canParse(url) ? new URL(url).searchParams : [])]
    .filter(([name, value]) => HOLDS_CREDENTIAL.test(name) && value.trim() !== '')
    .map(([, value]) => value.trim().split(/\s+/).at(-1)!);
  return [...new Set(values)].sort();
}

/**
 * Names the credentials of a server without saying them: the same key behind two names or addresses gives the same answer.
 * `all` stands for what the server sends together, and is null without a credential. `each` has one for every single key.
 */
export function credentialDigests(server: { readonly url: string; readonly headers: Readonly<Record<string, string>> }, salt: string): { readonly all: string | null; readonly each: readonly string[] } {
  const secrets = credentialsOfServer(server);
  const digest = (...of: string[]): string => createHash('sha256').update(JSON.stringify([salt, ...of])).digest('hex');
  return { all: secrets.length === 0 ? null : digest(...secrets), each: secrets.map((secret) => digest(secret)) };
}
