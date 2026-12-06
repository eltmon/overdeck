import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';

import type { BrowserAutomationConsoleEntry, BrowserAutomationNetworkEntry } from '@overdeck/contracts';

import {
  DIAGNOSTIC_BUFFER_LIMIT,
  consoleText,
  installTabDiagnostics,
  withoutDataPayload,
} from '../tab-diagnostics.js';

// PAN-6042 WI-6: console and network ring buffers per tab, capped at 200, with data: payloads redacted.

function fakeTab() {
  const page = new EventEmitter();
  const tab = {
    page: page as unknown as Parameters<typeof installTabDiagnostics>[0]['page'],
    consoleEntries: [] as BrowserAutomationConsoleEntry[],
    networkEntries: [] as BrowserAutomationNetworkEntry[],
  };
  installTabDiagnostics(tab);
  return { page, tab };
}

const consoleMessage = (text: string, options: { args?: number; type?: string; url?: string } = {}) => ({
  type: () => options.type ?? 'log',
  text: () => text,
  args: () => Array.from({ length: options.args ?? 1 }),
  location: () => ({ url: options.url ?? '', lineNumber: 0, columnNumber: 0 }),
});

const request = (url: string, errorText?: string) => ({
  url: () => url,
  method: () => 'GET',
  resourceType: () => 'fetch',
  failure: () => (errorText === undefined ? null : { errorText }),
});

describe('installTabDiagnostics', () => {
  it('keeps exactly the newest 200 console messages in order', () => {
    const { page, tab } = fakeTab();
    for (let i = 0; i < 250; i++) page.emit('console', consoleMessage(`message ${i}`));
    expect(tab.consoleEntries).toHaveLength(DIAGNOSTIC_BUFFER_LIMIT);
    expect(tab.consoleEntries.map((entry) => entry.text)).toEqual(
      Array.from({ length: 200 }, (_, i) => `message ${i + 50}`),
    );
  });

  it('records level, text, timestamp and a redacted source', () => {
    const { page, tab } = fakeTab();
    page.emit('console', consoleMessage('boom', { type: 'error', url: 'https://example.com/app.js' }));
    page.emit('console', consoleMessage('inline', { url: 'data:text/javascript,alert(1)' }));
    expect(tab.consoleEntries[0]).toMatchObject({ level: 'error', text: 'boom', source: 'https://example.com/app.js' });
    expect(Date.parse(tab.consoleEntries[0]!.timestamp)).not.toBeNaN();
    expect(tab.consoleEntries[1]!.source).toBe('data:text/javascript,…');
  });

  it('records a failed data: request with its payload redacted', () => {
    const { page, tab } = fakeTab();
    page.emit('requestfailed', request('data:text/html;base64,PHNjcmlwdD5zZWNyZXQ8L3NjcmlwdD4=', 'net::ERR_ABORTED'));
    expect(tab.networkEntries).toHaveLength(1);
    expect(tab.networkEntries[0]).toMatchObject({
      url: 'data:text/html,…',
      method: 'GET',
      status: null,
      failed: true,
      errorText: 'net::ERR_ABORTED',
      resourceType: 'fetch',
    });
    expect(JSON.stringify(tab.networkEntries)).not.toContain('PHNjcmlwdD5zZWNyZXQ8L3NjcmlwdD4');
  });

  it('records responses with their status and caps the network buffer at 200', () => {
    const { page, tab } = fakeTab();
    for (let i = 0; i < 205; i++) {
      page.emit('response', {
        url: () => `https://example.com/${i}`,
        status: () => 200 + (i % 2),
        request: () => ({ method: () => 'POST', resourceType: () => 'xhr' }),
      });
    }
    expect(tab.networkEntries).toHaveLength(200);
    expect(tab.networkEntries[0]).toMatchObject({ url: 'https://example.com/5', method: 'POST', status: 201, failed: false, resourceType: 'xhr' });
  });
});

describe('withoutDataPayload (ported t3code cases)', () => {
  it.each([
    ['data:image/png;base64,AAAA', 'data:image/png,…'],
    ['DATA:text/plain,secret', 'data:text/plain,…'],
    [' \tdata:text/html,<b>x</b>', 'data:text/html,…'],
    ['"data:text/plain,quoted"', 'data:text/plain,…'],
    ['data:not a type,payload', 'data:,…'],
    ['https://example.com/data:x', 'https://example.com/data:x'],
  ])('%s → %s', (input, expected) => {
    expect(withoutDataPayload(input)).toBe(expected);
  });
});

describe('consoleText', () => {
  it("cuts Chromium's own message after a data: URL and keeps a page's own text", () => {
    const chromium = consoleMessage('Not allowed to navigate top frame to data URL: data:text/html,<script>x</script>', { args: 0 });
    expect(consoleText(chromium)).toBe('Not allowed to navigate top frame to data URL: data:text/html,…');
    const own = consoleMessage('my data:text/plain,value');
    expect(consoleText(own)).toBe('my data:text/plain,value');
  });
});
