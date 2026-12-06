// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowserPage.ts @ 3001ddd865
// upstream: apps/server/src/preview/ServerBrowser.ts @ 3001ddd865
//
// PAN-6042 (browser epic PAN-6035, pillar P6): each tab's console and network
// ring buffers, read by `browser_snapshot` and effects (P6) and by P7's
// console and network commands. Ported: `DIAGNOSTIC_BUFFER_LIMIT`,
// `withoutDataPayload` and `consoleText` (ServerBrowserPage.ts), `pushBounded`
// and the `console` / `response` / `requestfailed` listeners (ServerBrowser.ts
// `wirePage`). Adaptations: the buffers live on `ServerTab` and survive a
// crash replacement; a console entry carries its `source` (the message's
// script URL, payload redacted); the listeners record only, they report no
// navigation status (P1's `wirePage` owns that).
import type { ConsoleMessage, Page, Request, Response } from 'playwright-core';

import type { BrowserAutomationConsoleEntry, BrowserAutomationNetworkEntry } from '@overdeck/contracts';

/** Most entries each ring buffer keeps (t3code). */
export const DIAGNOSTIC_BUFFER_LIMIT = 200;
/** Longest console text kept (t3code). */
const CONSOLE_TEXT_LIMIT = 2_000;
const URL_LIMIT = 2_048;

/** The tab fields the diagnostics write. */
export interface TabDiagnostics {
  readonly page: Pick<Page, 'on'>;
  readonly consoleEntries: BrowserAutomationConsoleEntry[];
  readonly networkEntries: BrowserAutomationNetworkEntry[];
}

/**
 * A `data:` URL carries its content, which can be a whole file, and URLs and diagnostics
 * reach tool results and provider logs. Keeps only the media type: the payload can hold any
 * character and parameters are page-chosen too.
 */
export const withoutDataPayload = (url: string) => {
  // Read the scheme as a browser would: it ignores leading controls and spaces, and tabs and
  // newlines anywhere. A snapshot's YAML value may be quoted and escaped; an escape that isn't a
  // tab or newline still decodes to something that can't start a scheme.
  const value = url
    .replace(/^["']/, '')
    .replace(/\\(x[\da-f]{2}|u[\da-f]{4}|.)/gi, (_escape, code: string) =>
      code.length > 1
        ? String.fromCharCode(Number.parseInt(code.slice(1), 16))
        : ({ t: '\t', n: '\n', r: '\r', '"': '"', '\\': '\\' } as Record<string, string>)[code] ?? '\u0001',
    )
    .replace(/[\t\n\r]/g, '')
    .replace(/^[\u0000- ]+/, '');
  const parsed = /^data:([^,;]*)/i.exec(value);
  if (!parsed) return url;
  const type = parsed[1]!.trim();
  const mediaType = /^[\w.+-]{1,64}\/[\w.+-]{1,64}$/.test(type) ? type : '';
  return `data:${mediaType},…`;
};

/**
 * Chromium's own console messages, which carry no arguments, quote `data:` URLs whole, as in a
 * blocked navigation or a CSP violation. Everything after the first one goes, since Chromium
 * accepts any type and a payload can hold any character. What a page logs itself is its own
 * text, like anything else it shows, so it stays.
 */
export const consoleText = (message: Pick<ConsoleMessage, 'args' | 'text'>) =>
  message.args().length > 0
    ? message.text()
    : message.text().replace(/(?<![a-z\d])data:[^,;]*[,;][\s\S]*/i, withoutDataPayload);

export const pushBounded = <A>(buffer: A[], entry: A, limit = DIAGNOSTIC_BUFFER_LIMIT) => {
  buffer.push(entry);
  if (buffer.length > limit) buffer.splice(0, buffer.length - limit);
};

function consoleSource(message: Pick<ConsoleMessage, 'location'>): string | undefined {
  try {
    const url = message.location().url;
    return url ? withoutDataPayload(url).slice(0, URL_LIMIT) : undefined;
  } catch {
    return undefined;
  }
}

/** Records the page's console messages and network requests into the tab's ring buffers. */
export function installTabDiagnostics(tab: TabDiagnostics): void {
  tab.page.on('console', (message: ConsoleMessage) => {
    const source = consoleSource(message);
    pushBounded(tab.consoleEntries, {
      level: message.type(),
      text: consoleText(message).slice(0, CONSOLE_TEXT_LIMIT),
      timestamp: new Date().toISOString(),
      ...(source === undefined ? {} : { source }),
    });
  });
  tab.page.on('response', (response: Response) => {
    const request = response.request();
    pushBounded(tab.networkEntries, {
      url: withoutDataPayload(response.url()).slice(0, URL_LIMIT),
      method: request.method(),
      status: response.status(),
      failed: false,
      timestamp: new Date().toISOString(),
      // PAN-6043 (P7): browser_network filters by it.
      resourceType: request.resourceType(),
    });
  });
  tab.page.on('requestfailed', (request: Request) => {
    pushBounded(tab.networkEntries, {
      url: withoutDataPayload(request.url()).slice(0, URL_LIMIT),
      method: request.method(),
      status: null,
      failed: true,
      errorText: request.failure()?.errorText ?? '',
      timestamp: new Date().toISOString(),
      resourceType: request.resourceType(),
    });
  });
}
