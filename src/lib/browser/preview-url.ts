// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: packages/shared/src/preview.ts @ c60c07ab2a1
// upstream: packages/shared/src/hostClassification.ts @ c60c07ab2a1
/**
 * URL normalization for browser tabs (PAN-6037). Every navigate and open goes
 * through `normalizePreviewUrl`: schemeless input gets `http` for loopback hosts and
 * `https` otherwise, and non-web schemes are refused. Ported subset; address-bar
 * search, PDF asset URLs and tab-id minting belong to later pillars.
 */
import { Schema } from 'effect';

// ── hostClassification.ts (subset) ──

export const normalizeHostname = (host: string): string =>
  host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/u, '');

const parseIpv4Address = (host: string): readonly number[] | null => {
  const parts = normalizeHostname(host).split('.').map(Number);
  return parts.length === 4 &&
    parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
    ? parts
    : null;
};

export const isLocalLoopbackHost = (host: string): boolean => {
  const normalized = normalizeHostname(host);
  if (normalized === 'localhost' || normalized === '::1') return true;
  return parseIpv4Address(normalized)?.[0] === 127;
};

export const isWildcardHost = (host: string | undefined): boolean =>
  host === '0.0.0.0' || host === '::' || host === '[::]';

// ── preview.ts (subset) ──

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1']);

const LOOPBACK_PREFIX_PATTERN = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::|\/|$)/i;

export function isLoopbackHost(host: string): boolean {
  if (LOOPBACK_HOSTS.has(host)) return true;
  if (host === '[::1]') return true;
  return false;
}

export class PreviewUrlNormalizationError extends Schema.TaggedErrorClass<PreviewUrlNormalizationError>()(
  'PreviewUrlNormalizationError',
  {
    inputLength: Schema.Number,
    reason: Schema.Literals(['empty', 'parse', 'unsupported-protocol']),
    protocol: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect),
  },
) {
  override get message(): string {
    const protocol = this.protocol === undefined ? '' : `: ${this.protocol}`;
    return `Invalid browser URL (${this.reason}${protocol}; input length ${this.inputLength}). Use an http(s) URL or a schemeless host such as localhost:5173. Omit url when opening a new tab to open a blank tab.`;
  }
}

export const isPreviewUrlNormalizationError = Schema.is(PreviewUrlNormalizationError);

function previewUrlProtocol(rawUrl: string): string | undefined {
  return /^([A-Za-z][A-Za-z\d+.-]*):/.exec(rawUrl)?.[1]?.toLowerCase().concat(':');
}

const BARE_HOST_PORT_PATTERN = /^[^/?#:@]+:\d+(?:[/?#]|$)/;
const URL_SCHEME_WITH_AUTHORITY_PATTERN = /^(?:[a-z][a-z\d+.-]*:\/\/|https?:\/)/i;
const KNOWN_NON_WEB_SCHEMES: ReadonlySet<string> = new Set([
  'about:',
  'blob:',
  'chrome:',
  'data:',
  'file:',
  'ftp:',
  'javascript:',
  'mailto:',
  'sms:',
  'ssh:',
  'tel:',
  'view-source:',
  'ws:',
  'wss:',
]);

export function normalizePreviewUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new PreviewUrlNormalizationError({ inputLength: rawUrl.length, reason: 'empty' });
  }
  const explicitProtocol = previewUrlProtocol(trimmed);
  if (explicitProtocol !== undefined && KNOWN_NON_WEB_SCHEMES.has(explicitProtocol)) {
    throw new PreviewUrlNormalizationError({
      inputLength: rawUrl.length,
      reason: 'unsupported-protocol',
      protocol: explicitProtocol,
    });
  }
  const useHttp = LOOPBACK_PREFIX_PATTERN.test(trimmed);
  const hasExplicitScheme =
    URL_SCHEME_WITH_AUTHORITY_PATTERN.test(trimmed) ||
    ((explicitProtocol === 'http:' || explicitProtocol === 'https:') &&
      !BARE_HOST_PORT_PATTERN.test(trimmed));
  const candidate = hasExplicitScheme ? trimmed : `${useHttp ? 'http' : 'https'}://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch (cause) {
    throw new PreviewUrlNormalizationError({
      inputLength: rawUrl.length,
      reason: 'parse',
      protocol: previewUrlProtocol(candidate),
      cause,
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new PreviewUrlNormalizationError({
      inputLength: rawUrl.length,
      reason: 'unsupported-protocol',
      protocol: parsed.protocol,
    });
  }
  // RFC 6761 keeps every *.localhost name on loopback, and Chromium resolves them there.
  const loopback =
    isLocalLoopbackHost(parsed.hostname) ||
    isWildcardHost(parsed.hostname) ||
    normalizeHostname(parsed.hostname).endsWith('.localhost');
  // Re-parse rather than swap the protocol so an explicit :443 survives as a non-default HTTP port.
  if (!hasExplicitScheme && !useHttp && loopback) {
    return new URL(`http://${trimmed}`).href;
  }
  return parsed.href;
}
