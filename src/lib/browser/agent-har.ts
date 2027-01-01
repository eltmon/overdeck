/**
 * `browser_capture` (PAN-6043, P7 of the browser epic PAN-6035, PRD §5.4, ORCA-36): records one
 * tab's requests as a HAR 1.2 file in the capture folder.
 *
 * Rules: start claims the tab (a mutation); stop is teardown (D-17: system lane, no claim, also
 * while a person controls the tab) and only the agent that started a capture may stop it. HAR
 * holds request headers (`Cookie`, `Authorization`), so agents may not capture a tab of another
 * profile (D-3), and get no request to a vendor with one writer (PAN-8213). At most 10 000 entries (then `truncated`); bodies only with `includeBodies`,
 * only for text-like types, at most 1 MiB each and 50 MiB in all (D-19). `data:` URLs keep only
 * their media type. A capture lives in a WeakMap keyed by the tab, so a crash replacement starts
 * clean, and `endHar` discards it without a file when the claim ends.
 */
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Request, Response } from 'playwright-core';

import { BROWSER_HAR_ENTRIES_MAX, type BrowserCaptureInput, type BrowserCaptureResult } from '@overdeck/contracts';

import { packageRoot } from '../paths.js';
import type { BrowserCaller } from './agent-caller.js';
import { captureFilePath, denyForeignData, visibleTo, type ObserveRuntime } from './agent-observe-runtime.js';
import { BrowserAgentError } from './agent-refs.js';
import type { ServerTab } from './host-types.js';
import { withoutDataPayload } from './tab-diagnostics.js';

export const HAR_BODY_MAX_BYTES = 1024 * 1024;
export const HAR_BODIES_TOTAL_MAX_BYTES = 50 * 1024 * 1024;
const HAR_POST_DATA_MAX_BYTES = 64 * 1024;
/** How long stop waits for entries still being built (bodies still arriving). */
const HAR_SETTLE_MS = 5_000;
const BODY_OMITTED = 'body omitted';

interface HarHeader {
  readonly name: string;
  readonly value: string;
}

export interface HarEntry {
  readonly startedDateTime: string;
  readonly time: number;
  readonly request: {
    readonly method: string;
    readonly url: string;
    readonly httpVersion: string;
    readonly headers: HarHeader[];
    readonly queryString: HarHeader[];
    readonly cookies: [];
    readonly headersSize: -1;
    readonly bodySize: number;
    readonly postData?: { readonly mimeType: string; readonly text: string };
  };
  readonly response: {
    readonly status: number;
    readonly statusText: string;
    readonly httpVersion: string;
    readonly headers: HarHeader[];
    readonly cookies: [];
    readonly content: { readonly size: number; readonly mimeType: string; readonly text?: string; readonly comment?: string };
    readonly redirectURL: string;
    readonly headersSize: -1;
    readonly bodySize: number;
  };
  readonly cache: Record<string, never>;
  readonly timings: { readonly blocked: number; readonly dns: number; readonly connect: number; readonly ssl: number; readonly send: number; readonly wait: number; readonly receive: number };
  readonly _resourceType: string;
  readonly _error?: string;
}

interface HarCapture {
  /** The agent that started it, or `operator`. */
  readonly owner: string;
  readonly startedAt: string;
  readonly includeBodies: boolean;
  readonly started: Map<Request, { readonly startedDateTime: string; readonly startMs: number; readonly seq: number }>;
  /** Built entries with the order their requests started in. */
  readonly entries: Array<{ readonly seq: number; readonly entry: HarEntry }>;
  nextSeq: number;
  readonly building: Set<Promise<void>>;
  /** Entries pushed or being built; never more than the limit. */
  reserved: number;
  truncated: boolean;
  bodyBytes: number;
  /** Removes the page listeners. */
  detach: () => void;
}

const captures = new WeakMap<ServerTab, HarCapture>();

const ownerOf = (caller: BrowserCaller) => (caller.kind === 'agent' ? caller.agentId : 'operator');

let creatorVersion: Promise<string> | undefined;
const overdeckVersion = () =>
  (creatorVersion ??= readFile(path.join(packageRoot, 'package.json'), 'utf8').then(
    (raw) => {
      const version = (JSON.parse(raw) as { version?: unknown }).version;
      return typeof version === 'string' ? version : 'unknown';
    },
    () => 'unknown',
  ));

const headerList = (headers: Record<string, string>): HarHeader[] => Object.entries(headers).map(([name, value]) => ({ name, value }));

const queryOf = (url: string): HarHeader[] => {
  try {
    return [...new URL(url).searchParams].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
};

/** D-19: response bodies kept only for these types. */
export const isTextLikeMime = (mimeType: string) => {
  const type = mimeType.split(';')[0]!.trim().toLowerCase();
  return type.startsWith('text/') || type.includes('json') || type.includes('xml') || type.includes('javascript') || type === 'application/x-www-form-urlencoded';
};

const span = (start: number, end: number) => (start >= 0 && end >= 0 && end >= start ? end - start : -1);

const timingsOf = (request: Request) => {
  const t = request.timing();
  return {
    blocked: -1,
    dns: span(t.domainLookupStart, t.domainLookupEnd),
    connect: span(t.connectStart, t.connectEnd),
    ssl: span(t.secureConnectionStart, t.connectEnd),
    send: 0,
    wait: span(t.requestStart, t.responseStart),
    receive: span(t.responseStart, t.responseEnd),
  };
};

const requestPart = async (request: Request, url: string) => {
  const headers = await request.allHeaders().catch(() => ({}) as Record<string, string>);
  const post = request.postData();
  const postBytes = post === null ? 0 : Buffer.byteLength(post);
  return {
    method: request.method(),
    url,
    httpVersion: '',
    headers: headerList(headers),
    queryString: queryOf(url),
    cookies: [] as [],
    headersSize: -1 as const,
    bodySize: postBytes,
    ...(post !== null && postBytes <= HAR_POST_DATA_MAX_BYTES
      ? { postData: { mimeType: headers['content-type'] ?? '', text: post } }
      : {}),
  };
};

/** The response content: the body when kept (D-19), else a size and a comment. */
const contentOf = async (capture: HarCapture, response: Response, mimeType: string) => {
  if (!capture.includeBodies) return { size: -1, mimeType };
  if (!isTextLikeMime(mimeType)) return { size: -1, mimeType, comment: BODY_OMITTED };
  const body = await response.body().catch(() => null);
  if (body === null) return { size: -1, mimeType, comment: BODY_OMITTED };
  if (body.byteLength > HAR_BODY_MAX_BYTES || capture.bodyBytes + body.byteLength > HAR_BODIES_TOTAL_MAX_BYTES) {
    return { size: body.byteLength, mimeType, comment: BODY_OMITTED };
  }
  capture.bodyBytes += body.byteLength;
  return { size: body.byteLength, mimeType, text: body.toString('utf8') };
};

async function buildEntry(capture: HarCapture, request: Request, failed: boolean, startedAt: { readonly startedDateTime: string; readonly startMs: number } | undefined): Promise<HarEntry> {
  const startedDateTime = startedAt?.startedDateTime ?? new Date().toISOString();
  const url = withoutDataPayload(request.url());
  const timings = timingsOf(request);
  const elapsed = request.timing().responseEnd;
  const time = elapsed >= 0 ? elapsed : startedAt ? Math.max(0, Date.now() - startedAt.startMs) : 0;
  const base = { startedDateTime, time, request: await requestPart(request, url), cache: {}, timings, _resourceType: request.resourceType() };
  const response = failed ? null : await request.response().catch(() => null);
  if (!response) {
    return {
      ...base,
      response: { status: 0, statusText: '', httpVersion: '', headers: [], cookies: [], content: { size: 0, mimeType: 'x-unknown' }, redirectURL: '', headersSize: -1, bodySize: -1 },
      ...(failed ? { _error: request.failure()?.errorText ?? '' } : {}),
    };
  }
  const headers = await response.allHeaders().catch(() => ({}) as Record<string, string>);
  const mimeType = headers['content-type'] ?? 'x-unknown';
  const content = await contentOf(capture, response, mimeType);
  return {
    ...base,
    response: {
      status: response.status(),
      statusText: response.statusText(),
      httpVersion: '',
      headers: headerList(headers),
      cookies: [],
      content,
      redirectURL: headers.location ?? '',
      headersSize: -1,
      bodySize: content.size,
    },
  };
}

function listen(tab: ServerTab, capture: HarCapture): () => void {
  const onRequest = (request: Request) => {
    capture.started.set(request, { startedDateTime: new Date().toISOString(), startMs: Date.now(), seq: capture.nextSeq++ });
  };
  const finish = (failed: boolean) => (request: Request) => {
    if (capture.reserved >= BROWSER_HAR_ENTRIES_MAX) {
      capture.truncated = true;
      capture.started.delete(request);
      return;
    }
    capture.reserved += 1;
    const startedAt = capture.started.get(request);
    capture.started.delete(request);
    const seq = startedAt?.seq ?? capture.nextSeq++;
    const building = buildEntry(capture, request, failed, startedAt).then(
      (entry) => void capture.entries.push({ seq, entry }),
      () => {
        capture.reserved -= 1;
      },
    );
    capture.building.add(building);
    void building.finally(() => capture.building.delete(building));
  };
  const onFinished = finish(false);
  const onFailed = finish(true);
  tab.page.on('request', onRequest);
  tab.page.on('requestfinished', onFinished);
  tab.page.on('requestfailed', onFailed);
  return () => {
    tab.page.off('request', onRequest);
    tab.page.off('requestfinished', onFinished);
    tab.page.off('requestfailed', onFailed);
  };
}

const settle = async (capture: HarCapture) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([...capture.building]),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, HAR_SETTLE_MS);
    }),
  ]);
  clearTimeout(timer);
};

/** `browser_capture start|stop`. */
export async function harCapture(
  rt: Pick<ObserveRuntime, 'browser' | 'overdeckHome' | 'now'>,
  caller: BrowserCaller,
  input: BrowserCaptureInput,
): Promise<BrowserCaptureResult> {
  const target = await rt.browser.resolveTarget(caller, input.tabId);
  denyForeignData(caller, target);
  if (input.action === 'start') {
    return rt.browser.runMutation(caller, target, async (tab) => {
      if (captures.has(tab)) throw new BrowserAgentError('browser_capture_active', 'A capture is already running on this tab. Stop it with browser_capture action=stop.');
      const capture: HarCapture = {
        owner: ownerOf(caller),
        startedAt: new Date((rt.now ?? Date.now)()).toISOString(),
        includeBodies: input.includeBodies === true,
        started: new Map(),
        entries: [],
        nextSeq: 0,
        building: new Set(),
        reserved: 0,
        truncated: false,
        bodyBytes: 0,
        detach: () => undefined,
      };
      capture.detach = listen(tab, capture);
      captures.set(tab, capture);
      return { action: 'start', startedAt: capture.startedAt };
    });
  }
  return rt.browser.runTeardown(target, async (tab) => {
    const capture = captures.get(tab);
    if (!capture) throw new BrowserAgentError('browser_capture_not_active', 'No capture is running on this tab. Start one with browser_capture action=start.');
    if (caller.kind === 'agent' && capture.owner !== caller.agentId) {
      throw new BrowserAgentError('browser_agent_mismatch', 'Another agent started the capture on this tab.');
    }
    captures.delete(tab);
    capture.detach();
    await settle(capture);
    const visible = visibleTo(caller);
    const entries = [...capture.entries].sort((a, b) => a.seq - b.seq).map(({ entry }) => entry).filter((entry) => visible(entry.request.url));
    const har = { log: { version: '1.2', creator: { name: 'Overdeck', version: await overdeckVersion() }, pages: [], entries } };
    const file = await captureFilePath(rt, caller, tab.tabId, 'har');
    await writeFile(file, JSON.stringify(har), { mode: 0o600, flag: 'wx' });
    const { size } = await stat(file);
    return { action: 'stop', startedAt: capture.startedAt, path: file, entries: entries.length, sizeBytes: size, truncated: capture.truncated };
  });
}

/** D-17: the claim ended; drop the capture and write nothing. */
export async function endHar(tab: ServerTab): Promise<void> {
  const capture = captures.get(tab);
  if (!capture) return;
  captures.delete(tab);
  capture.detach();
}

/** D-18: the running capture, for `browser_status`. */
export function harCaptureOf(tab: ServerTab): { readonly startedAt: string; readonly entries: number } | null {
  const capture = captures.get(tab);
  return capture ? { startedAt: capture.startedAt, entries: capture.entries.length } : null;
}
