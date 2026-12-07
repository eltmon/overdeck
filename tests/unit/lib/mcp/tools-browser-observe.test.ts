/**
 * PAN-6043 WI-18: the browser_* observe MCP tools proxy their /api/browser/agent/* route, frame
 * page data as untrusted and pass route errors through as text.
 */
import { describe, expect, it } from 'vitest';

import { requiredScopeFor } from '../../../../src/dashboard/server/route-scopes.js';
import { BROWSER_OBSERVE_TOOLS } from '../../../../src/lib/mcp/tools-browser-observe.js';
import { UNTRUSTED_PAGE_SENTENCE } from '../../../../src/lib/mcp/tools-browser.js';
import { callTool, connectClient, fakeApi, resultText } from './harness.js';

const ROUTES: Record<string, string> = {
  browser_console: 'console',
  browser_network: 'network',
  browser_capture: 'capture',
  browser_intercept: 'intercept',
  browser_emulate: 'emulate',
  browser_cookies: 'cookies',
  browser_storage: 'storage',
  browser_clipboard: 'clipboard',
  browser_pdf: 'pdf',
  browser_download: 'download',
  browser_record: 'recording',
};

describe('browser observe tools', () => {
  it('lists 11 agent-only tools whose scope is their route scope', () => {
    expect(BROWSER_OBSERVE_TOOLS.map((tool) => tool.name)).toEqual(Object.keys(ROUTES));
    for (const tool of BROWSER_OBSERVE_TOOLS) {
      expect(tool.audience, tool.name).toBe('agent');
      expect(tool.scope, tool.name).toBe(requiredScopeFor('POST', `/api/browser/agent/${ROUTES[tool.name]}`));
    }
  });

  it('send their arguments to their route', async () => {
    const api = fakeApi(
      Object.fromEntries(Object.values(ROUTES).map((route) => [`POST /api/browser/agent/${route}`, { status: 200, json: { ok: true } }])),
    );
    const client = await connectClient(api, ['read:state', 'tell'], true);
    await callTool(client, 'browser_cookies', { action: 'get', name: 'sid' });
    await callTool(client, 'browser_record', { tabId: 'tab-1', action: 'start' });
    await callTool(client, 'browser_emulate', { offline: true });
    expect(api.calls).toEqual([
      { method: 'POST', path: '/api/browser/agent/cookies', body: { action: 'get', name: 'sid' } },
      { method: 'POST', path: '/api/browser/agent/recording', body: { tabId: 'tab-1', action: 'start' } },
      { method: 'POST', path: '/api/browser/agent/emulate', body: { offline: true } },
    ]);
  });

  it('start page data with the untrusted sentence and return file answers as plain JSON', async () => {
    const api = fakeApi({
      'POST /api/browser/agent/console': { status: 200, json: { entries: [], untrusted: true } },
      'POST /api/browser/agent/network': { status: 200, json: { entries: [], untrusted: true } },
      'POST /api/browser/agent/intercept': { status: 200, json: { rules: [], hits: [], untrusted: true } },
      'POST /api/browser/agent/cookies': { status: 200, json: { cookies: [], untrusted: true } },
      'POST /api/browser/agent/storage': { status: 200, json: { value: 'v', untrusted: true } },
      'POST /api/browser/agent/clipboard': { status: 200, json: { text: 'x', untrusted: true } },
      'POST /api/browser/agent/pdf': { status: 200, json: { path: '/h/tab-1-1.pdf', sizeBytes: 4 } },
    });
    const client = await connectClient(api, ['read:state', 'tell'], true);
    for (const [name, args] of [
      ['browser_console', {}],
      ['browser_network', {}],
      ['browser_intercept', { action: 'list' }],
      ['browser_cookies', { action: 'get' }],
      ['browser_storage', { area: 'local', action: 'get' }],
      ['browser_clipboard', { action: 'read' }],
    ] as const) {
      expect(resultText(await callTool(client, name, args)).startsWith(UNTRUSTED_PAGE_SENTENCE), name).toBe(true);
    }
    expect(JSON.parse(resultText(await callTool(client, 'browser_pdf', {})))).toEqual({ path: '/h/tab-1-1.pdf', sizeBytes: 4 });
  });

  it('passes a route refusal through as HTTP <status> <code>: <message>', async () => {
    const api = fakeApi({
      'POST /api/browser/agent/cookies': {
        status: 403,
        json: { error: 'browser_profile_data_denied', message: 'This tab uses default. Open your own tab with browser_open.' },
      },
    });
    const client = await connectClient(api, ['read:state', 'tell'], true);
    const result = await callTool(client, 'browser_cookies', { action: 'get' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('HTTP 403 browser_profile_data_denied: This tab uses default. Open your own tab with browser_open.');
  });

  it('expose only passwordFile for sign-in credentials', () => {
    const emulate = BROWSER_OBSERVE_TOOLS.find((tool) => tool.name === 'browser_emulate')!;
    const credentials = (emulate.inputSchema.properties as Record<string, { properties: Record<string, unknown> }>)['credentials']!;
    expect(Object.keys(credentials.properties)).toEqual(['username', 'passwordFile', 'origin']);
  });
});
