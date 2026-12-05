/**
 * plan-usage/http-source.ts — generic HTTP quota sources (PAN-6055 WI-16, NFR-6).
 *
 * An operator-run quota service answers `GET <url>` (bearer token optional,
 * saved as `source-<sourceId>` in the usage credential store) with an
 * `HttpQuotaResponse` v1 body. The read refuses redirects (a redirect would
 * bypass the source URL rule) and is bounded: at most 256 KiB, 50 accounts,
 * 20 windows per account, labels cut to 80 characters, `usedPercent`
 * clamped to 0–100. A body that is too large or fails the schema makes the
 * source's status "unreadable quota response".
 *
 * Each account is keyed `http:<sourceId>:<account id>` (id cut to
 * `[A-Za-z0-9._-]`, 64 characters) and listed under its `provider` when that
 * is a known usage provider, else under the source's own provider.
 */

import { createHash } from 'node:crypto';
import { HttpQuotaResponse, type PlanUsageWindow } from '@overdeck/contracts';
import { Schema } from 'effect';

import { parseRetryAfter } from './claude.js';
import {
  SourceReadError,
  isoFromEpochOrIso,
  type CollectedAccount,
  type CollectorContext,
  type FetchLike,
} from './collector.js';
import type { PlanUsageSourceConfig } from './config.js';
import { isUsageProviderId } from './providers.js';

export const HTTP_QUOTA_MAX_BYTES = 256 * 1024;
export const HTTP_QUOTA_MAX_ACCOUNTS = 50;
export const HTTP_QUOTA_MAX_WINDOWS = 20;
const MAX_LABEL = 80;
const UNREADABLE = 'unreadable quota response';

export type HttpSourceAccount = CollectedAccount & { provider: string };

/** The body text, or null when it is larger than `maxBytes`. */
async function readBounded(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) {
    const text = await response.text();
    return Buffer.byteLength(text) > maxBytes ? null : text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface HttpQuotaReply {
  status: number;
  retryAfterSec: number | null;
  /** The decoded body; null for a non-2xx answer. */
  quota: HttpQuotaResponse | null;
}

/** GET a quota source. Throws SourceReadError for a body that is too large or not a v1 response. */
export async function fetchHttpQuota(
  url: string,
  token: string | null,
  signal: AbortSignal,
  fetchImpl: FetchLike,
  nowMs: number = Date.now(),
): Promise<HttpQuotaReply> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const response = await fetchImpl(url, { headers, signal, redirect: 'error' });
  const retryAfterSec = parseRetryAfter(response.headers.get('retry-after'), nowMs);
  if (response.status < 200 || response.status > 299) {
    await response.body?.cancel().catch(() => undefined);
    return { status: response.status, retryAfterSec, quota: null };
  }
  const text = await readBounded(response, HTTP_QUOTA_MAX_BYTES);
  if (text === null) throw new SourceReadError(UNREADABLE);
  try {
    return { status: response.status, retryAfterSec, quota: Schema.decodeUnknownSync(HttpQuotaResponse)(JSON.parse(text)) };
  } catch {
    throw new SourceReadError(UNREADABLE);
  }
}

function cut(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

const SHORT_LABELS = { session: 'Sess', weekly: 'Wk', monthly: 'Mo' } as const;

function toWindow(window: HttpQuotaResponse['accounts'][number]['windows'][number]): PlanUsageWindow {
  const usedPercent = Math.round(Math.min(100, Math.max(0, window.usedPercent)) * 10) / 10;
  const label = cut(window.label, MAX_LABEL);
  const other = window.kind === 'other';
  return {
    id: other ? `pool:${cut(window.id, 64)}` : window.kind,
    kind: other ? 'pool' : window.kind,
    label,
    shortLabel: other ? cut(label, 12) : SHORT_LABELS[window.kind],
    usedPercent,
    resetsAt: isoFromEpochOrIso(window.resetsAt ?? null),
    windowMinutes: window.windowDurationMins ?? null,
    modelScope: null,
    limitReached: usedPercent >= 100,
    ...(window.group !== undefined ? { group: cut(window.group, MAX_LABEL) } : {}),
  };
}

/**
 * The account id as used in its key: `[A-Za-z0-9._-]`, at most 64 characters.
 * An id that holds an email (a source keyed by login) is replaced by a hash
 * first, so no form of the address reaches the key: sanitizing would turn
 * `alice@corp.com` into `alice_corp.com`, which the email masking no longer
 * recognizes.
 */
function accountKeyId(raw: string): string {
  if (raw.includes('@')) return `h${createHash('sha256').update(raw).digest('hex').slice(0, 12)}`;
  return cut(raw.replace(/[^A-Za-z0-9._-]/g, '_'), 64);
}

/** Map a decoded body to accounts, within the NFR-6 bounds. */
export function httpQuotaAccounts(sourceId: string, quota: HttpQuotaResponse): HttpSourceAccount[] {
  return quota.accounts.slice(0, HTTP_QUOTA_MAX_ACCOUNTS).map((entry) => {
    const windows: PlanUsageWindow[] = [];
    for (const window of entry.windows.slice(0, HTTP_QUOTA_MAX_WINDOWS).map(toWindow)) {
      if (!windows.some((existing) => existing.id === window.id)) windows.push(window);
    }
    const id = accountKeyId(entry.id);
    return {
      key: `http:${sourceId}:${id}`,
      label: cut(entry.label, MAX_LABEL),
      email: null,
      plan: entry.plan ? cut(entry.plan, MAX_LABEL) : null,
      status: 'ok',
      error: null,
      source: 'http',
      windows,
      credits: null,
      provider: entry.provider !== undefined && isUsageProviderId(entry.provider) ? entry.provider : `http:${sourceId}`,
    };
  });
}

/** "<label>" or "HTTP source <n>" by 1-based HTTP-source order; never the URL or host. */
function sourceName(source: PlanUsageSourceConfig, sources: readonly PlanUsageSourceConfig[]): string {
  if (source.label) return source.label;
  const index = sources.filter((entry) => entry.kind === 'http').findIndex((entry) => entry.id === source.id);
  return `HTTP source ${index + 1}`;
}

/** The `http:<sourceId>` unit's poller. */
export async function pollHttpSource(source: PlanUsageSourceConfig, ctx: CollectorContext): Promise<HttpSourceAccount[]> {
  const token = await ctx.readCredential(`source-${source.id}`);
  const reply = await fetchHttpQuota(source.url, token, ctx.signal, ctx.fetch, ctx.now());
  if (reply.quota === null) {
    const name = sourceName(source, ctx.config.sources);
    if (reply.status === 401 || reply.status === 403) throw new SourceReadError(`${name} key rejected`);
    if (reply.status === 429) throw new SourceReadError(`Rate limited by ${name}`, 429, reply.retryAfterSec);
    throw new SourceReadError(`HTTP ${reply.status} from provider`, reply.status);
  }
  return httpQuotaAccounts(source.id, reply.quota);
}
