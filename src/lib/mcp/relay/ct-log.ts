/**
 * PAN-5496 W-1 (FR-1, FR-6, D-2, D-7): Certificate Transparency lookups through crt.sh.
 *
 * `lookupCtLog(name)` asks `https://crt.sh/?q=<name>&output=json` for every logged
 * certificate for one name and parses the rows into `CtLogEntry` values. crt.sh logs a
 * precertificate and the final certificate under the same serial, so rows are
 * deduplicated by normalized serial. crt.sh is often down (502 with an HTML body), so
 * every failure is a typed result, never a throw: the caller treats any failure as
 * "no answer" and changes nothing.
 *
 * Requests carry only a generic `User-Agent` and `Accept` header (NFR-4). The timeout
 * uses AbortController + setTimeout so fake timers drive it in tests (NFR-2).
 */

export const CRT_SH_URL = 'https://crt.sh/';
export const CT_FETCH_TIMEOUT_MS = 60_000;
export const CT_MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface CtLogEntry {
  /** Normalized serial (see `normalizeSerial`). */
  serial: string;
  issuer: string;
  /** Lowercased names from `name_value` and `common_name`, deduplicated. */
  names: string[];
  /** ISO time, or `''` when crt.sh gave no parseable `not_before`. */
  notBefore: string;
  notAfter: string;
  crtShId: number;
}

export type CtLookupFailure = 'network' | 'timeout' | 'http_status' | 'too_large' | 'bad_json';

export type CtLookup = { ok: true; entries: CtLogEntry[] } | { ok: false; reason: CtLookupFailure; detail: string };

export type CtFetch = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>;

const REQUEST_HEADERS: Record<string, string> = { 'User-Agent': 'overdeck-ct-watch', Accept: 'application/json' };

/** D-2: lowercase, no colons or whitespace, no leading zeros (`'0'` if nothing remains). */
export function normalizeSerial(serial: string): string {
  return serial.toLowerCase().replace(/[:\s]/g, '').replace(/^0+/, '') || '0';
}

/** `'a.mcp.overdeck.ai'` → `'*.mcp.overdeck.ai'`: the wildcard that covers every sibling. */
export function zoneWildcard(hostname: string): string {
  return '*.' + hostname.slice(hostname.indexOf('.') + 1);
}

export function crtShQueryUrl(name: string): string {
  return `${CRT_SH_URL}?q=${encodeURIComponent(name)}&output=json`;
}

/** crt.sh prints UTC times without a zone; treat a zoneless time as UTC. */
function parseCrtShDate(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const text = value.trim();
  const ms = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/i.test(text) ? text : `${text}Z`);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function rowNames(row: Record<string, unknown>): string[] {
  const raw = (row.name_value as string).split('\n');
  if (typeof row.common_name === 'string') raw.push(row.common_name);
  const names = new Set<string>();
  for (const name of raw) {
    const clean = name.trim().toLowerCase();
    if (clean) names.add(clean);
  }
  return [...names];
}

/** `null` when `text` is not a JSON array; malformed rows are skipped; first row per serial wins. */
export function parseCrtShJson(text: string): CtLogEntry[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const bySerial = new Map<string, CtLogEntry>();
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue;
    const row = item as Record<string, unknown>;
    if (typeof row.serial_number !== 'string' || typeof row.name_value !== 'string') continue;
    const notAfter = parseCrtShDate(row.not_after);
    if (notAfter === null) continue;
    const serial = normalizeSerial(row.serial_number);
    if (bySerial.has(serial)) continue;
    bySerial.set(serial, {
      serial,
      issuer: typeof row.issuer_name === 'string' ? row.issuer_name : '',
      names: rowNames(row),
      notBefore: parseCrtShDate(row.not_before) ?? '',
      notAfter,
      crtShId: typeof row.id === 'number' ? row.id : 0,
    });
  }
  return [...bySerial.values()];
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

/** FR-1/D-7: one crt.sh query. Never throws; every failure maps to a reason. */
export async function lookupCtLog(name: string, fetchImpl: CtFetch = (url, init) => fetch(url, init)): Promise<CtLookup> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, CT_FETCH_TIMEOUT_MS);
  const failed = (error: unknown): CtLookup =>
    timedOut
      ? { ok: false, reason: 'timeout', detail: `no answer within ${CT_FETCH_TIMEOUT_MS} ms` }
      : { ok: false, reason: 'network', detail: message(error) };
  try {
    let response: Response;
    try {
      response = await fetchImpl(crtShQueryUrl(name), { signal: controller.signal, headers: { ...REQUEST_HEADERS } });
    } catch (error) {
      return failed(error);
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, reason: 'http_status', detail: `status ${response.status}` };
    }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > CT_MAX_BODY_BYTES) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, reason: 'too_large', detail: `content-length ${declared}` };
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      return failed(error);
    }
    if (text.length > CT_MAX_BODY_BYTES) return { ok: false, reason: 'too_large', detail: `body ${text.length} chars` };
    const entries = parseCrtShJson(text);
    if (entries === null) return { ok: false, reason: 'bad_json', detail: 'body is not a JSON array' };
    return { ok: true, entries };
  } finally {
    clearTimeout(timer);
  }
}
