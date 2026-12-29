/** PAN-7797 WI-3: request_sign_in and sign_in_wait proxy the sign-in routes. */
import { describe, expect, it } from 'vitest';

import { SIGN_IN_TOOLS } from '../../../../src/lib/mcp/tools-sign-in.js';
import { callTool, connectClient, fakeApi, resultJson, resultText } from './harness.js';

const NAMES = SIGN_IN_TOOLS.map((tool) => tool.name);

describe('the sign-in tools', () => {
  it('are listed only to an agent token', async () => {
    const names = async (isAgent: boolean) =>
      (await (await connectClient(fakeApi({}), ['read:state', 'tell'], isAgent)).listTools()).tools.map((tool) => tool.name).filter((name) => NAMES.includes(name));
    expect(NAMES).toEqual(['request_sign_in', 'sign_in_wait']);
    expect(await names(false)).toEqual([]);
    expect(await names(true)).toEqual(NAMES);
  });

  it('request_sign_in sends its arguments and passes the answer through', async () => {
    const pending = { requestId: 'r1', status: 'pending', message: 'm', next: { tool: 'sign_in_wait', arguments: { requestId: 'r1' } } };
    const api = fakeApi({ 'POST /api/browser/agent/sign-in': { status: 201, json: pending } });
    const client = await connectClient(api, ['read:state', 'tell'], true);
    const own = { site: 'Atlassian', reason: 'Create a token', url: 'https://id.atlassian.com' };
    const overdeck = { browser: 'overdeck', why: 'It stays open for hours', tabId: 't1', site: 'Atlassian', reason: 'Create a token', doneUrl: 'https://acme.atlassian.net' };
    for (const args of [own, overdeck]) expect(resultJson(await callTool(client, 'request_sign_in', args))).toEqual(pending);
    expect(api.calls).toEqual([own, overdeck].map((body) => ({ method: 'POST', path: '/api/browser/agent/sign-in', body })));
  });

  it('request_sign_in asks for the public address first, and names the helper in Chrome (PAN-7838)', async () => {
    const tool = SIGN_IN_TOOLS[0]!;
    expect(tool.description).toContain('public address of the page as url');
    expect(tool.description).toContain('delegate_task with chrome: true');
    expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(['url', 'browser', 'why']));
  });

  it('sign_in_wait waits 50 s, encodes the id and shows a refusal as an error', async () => {
    const api = fakeApi({
      'GET /api/browser/agent/sign-in/a%2Fb/wait?timeoutMs=50000': { status: 404, json: { error: 'unknown_request', message: 'No such sign-in request.' } },
    });
    const client = await connectClient(api, ['read:state', 'tell'], true);
    const refused = await callTool(client, 'sign_in_wait', { requestId: 'a/b' });
    expect(refused.isError).toBe(true);
    expect(resultText(refused)).toBe('HTTP 404 unknown_request: No such sign-in request.');
    expect((await callTool(client, 'sign_in_wait', {})).isError).toBe(true);
    expect(api.calls).toHaveLength(1);
  });
});
