/**
 * PAN-4943 W-PR1 WI-7/WI-8: the link_pull_request tool and the three
 * agent-only PR watch tools.
 */
import { describe, expect, it } from 'vitest';

import { PR_LINK_TOOLS, PR_WAIT_TOOLS, PR_WATCH_TOOLS } from '../../../../src/lib/mcp/tools-pr.js';
import { callTool, connectClient, fakeApi, resultJson, resultText } from './harness.js';

const SCOPES = ['read:conversations', 'tell'];
const PR_URL = 'https://github.com/eltmon/overdeck/pull/42';

describe('MCP tool: link_pull_request (PAN-4943 WI-7)', () => {
  it('with conversation and an agent caller, posts { ref, source: "agent" } to the conversation route', async () => {
    const api = fakeApi({ 'POST /api/conversations/conv-a/pull-requests': { status: 201, json: { host: 'github.com', repository: 'eltmon/overdeck', number: 42 } } });
    const client = await connectClient(api, SCOPES, true, PR_LINK_TOOLS);
    const result = await callTool(client, 'link_pull_request', { ref: PR_URL, conversation: 'conv-a' });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result)).toEqual({ host: 'github.com', repository: 'eltmon/overdeck', number: 42 });
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/conversations/conv-a/pull-requests', body: { ref: PR_URL, source: 'agent' } }]);
  });

  it('with conversation and a non-agent caller, posts { ref } with no source', async () => {
    const api = fakeApi({ 'POST /api/conversations/conv-a/pull-requests': { status: 201, json: { ok: true } } });
    const client = await connectClient(api, SCOPES, false, PR_LINK_TOOLS);
    const result = await callTool(client, 'link_pull_request', { ref: PR_URL, conversation: 'conv-a' });
    expect(result.isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/conversations/conv-a/pull-requests', body: { ref: PR_URL } }]);
  });

  it('with conversation = @desk/conv-a, posts to the encoded linked-machine path', async () => {
    const api = fakeApi({ 'POST /api/conversations/%40desk%2Fconv-a/pull-requests': { status: 201, json: { ok: true } } });
    const client = await connectClient(api, SCOPES, true, PR_LINK_TOOLS);
    const result = await callTool(client, 'link_pull_request', { ref: PR_URL, conversation: '@desk/conv-a' });
    expect(result.isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/conversations/%40desk%2Fconv-a/pull-requests', body: { ref: PR_URL, source: 'agent' } }]);
  });

  it('without conversation, an agent caller posts { ref } to /api/self/pull-requests', async () => {
    const api = fakeApi({ 'POST /api/self/pull-requests': { status: 201, json: { ok: true } } });
    const client = await connectClient(api, SCOPES, true, PR_LINK_TOOLS);
    const result = await callTool(client, 'link_pull_request', { ref: PR_URL });
    expect(result.isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/self/pull-requests', body: { ref: PR_URL } }]);
  });

  it('without conversation, a non-agent caller gets the error text and sends no request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, SCOPES, false, PR_LINK_TOOLS);
    const result = await callTool(client, 'link_pull_request', { ref: PR_URL });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('conversation is required unless an Overdeck agent calls this tool');
    expect(api.calls).toEqual([]);
  });

  it('a 404 no-conversation answer comes back as an HTTP 404 tool error', async () => {
    const api = fakeApi({
      'POST /api/self/pull-requests': { status: 404, json: { error: 'this agent has no conversation; pass conversation to link_pull_request', code: 'no-conversation' } },
    });
    const client = await connectClient(api, SCOPES, true, PR_LINK_TOOLS);
    const result = await callTool(client, 'link_pull_request', { ref: PR_URL });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('HTTP 404: this agent has no conversation; pass conversation to link_pull_request');
  });

  it('a missing ref is a tool error and sends no request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, SCOPES, true, PR_LINK_TOOLS);
    const result = await callTool(client, 'link_pull_request', { conversation: 'conv-a' });
    expect(result.isError).toBe(true);
    expect(api.calls).toEqual([]);
  });
});

describe('MCP tools: watch_pull_request, list_pull_request_watches, unwatch_pull_request (PAN-4943 WI-8)', () => {
  const AGENT_SCOPES = ['read:state', 'tell'];

  it('watch_pull_request posts { url } to /api/self/pull-request-watches', async () => {
    const api = fakeApi({ 'POST /api/self/pull-request-watches': { status: 201, json: { watch: { id: 'w1' }, created: true } } });
    const client = await connectClient(api, AGENT_SCOPES, true, PR_WATCH_TOOLS);
    const result = await callTool(client, 'watch_pull_request', { url: PR_URL });
    expect(result.isError).toBeFalsy();
    expect(resultJson(result)).toEqual({ watch: { id: 'w1' }, created: true });
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/self/pull-request-watches', body: { url: PR_URL } }]);
  });

  it('a missing url is a tool error and sends no request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, AGENT_SCOPES, true, PR_WATCH_TOOLS);
    const result = await callTool(client, 'watch_pull_request', {});
    expect(result.isError).toBe(true);
    expect(api.calls).toEqual([]);
  });

  it('list_pull_request_watches gets /api/self/pull-request-watches with no body', async () => {
    const api = fakeApi({ 'GET /api/self/pull-request-watches': { status: 200, json: { watches: [] } } });
    const client = await connectClient(api, AGENT_SCOPES, true, PR_WATCH_TOOLS);
    const result = await callTool(client, 'list_pull_request_watches', {});
    expect(result.isError).toBeFalsy();
    expect(resultJson(result)).toEqual({ watches: [] });
    expect(api.calls).toEqual([{ method: 'GET', path: '/api/self/pull-request-watches' }]);
  });

  it('unwatch_pull_request URL-encodes the id and deletes /api/self/pull-request-watches/:id', async () => {
    const api = fakeApi({ 'DELETE /api/self/pull-request-watches/w%2F1': { status: 200, json: { removed: true, id: 'w/1' } } });
    const client = await connectClient(api, AGENT_SCOPES, true, PR_WATCH_TOOLS);
    const result = await callTool(client, 'unwatch_pull_request', { id: 'w/1' });
    expect(result.isError).toBeFalsy();
    expect(api.calls).toEqual([{ method: 'DELETE', path: '/api/self/pull-request-watches/w%2F1' }]);
  });

  it('a missing id is a tool error and sends no request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, AGENT_SCOPES, true, PR_WATCH_TOOLS);
    const result = await callTool(client, 'unwatch_pull_request', {});
    expect(result.isError).toBe(true);
    expect(api.calls).toEqual([]);
  });
});

describe('MCP tools: wait_pull_request and wait_ci (PAN-6698 WI-9)', () => {
  const SHA = 'a'.repeat(40);
  const PR_WAIT = 'GET /api/github/pull-requests/eltmon/overdeck/42/wait?until=checks&timeoutMs=50000';

  it('wait_pull_request answers pending with the call to make again', async () => {
    const api = fakeApi({ [PR_WAIT]: { status: 200, json: { status: 'pending', pr: { headSha: SHA } } } });
    const client = await connectClient(api, ['read:state'], true, PR_WAIT_TOOLS);
    expect(resultJson(await callTool(client, 'wait_pull_request', { url: PR_URL, until: 'checks' }))).toEqual({
      status: 'pending', pr: { headSha: SHA }, next: { tool: 'wait_pull_request', arguments: { url: PR_URL, until: 'checks' } },
    });
  });

  it('wait_pull_request passes a done answer through', async () => {
    const answer = { status: 'done', outcome: 'failure', reason: 'checks-red', pr: {} };
    const api = fakeApi({ [PR_WAIT]: { status: 200, json: answer } });
    const client = await connectClient(api, ['read:state'], true, PR_WAIT_TOOLS);
    expect(resultJson(await callTool(client, 'wait_pull_request', { url: PR_URL, until: 'checks' }))).toEqual(answer);
  });

  it('wait_pull_request refuses an unknown until and a URL that is not a PR, sending no request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, ['read:state'], true, PR_WAIT_TOOLS);
    expect((await callTool(client, 'wait_pull_request', { url: PR_URL, until: 'deployed' })).isError).toBe(true);
    expect((await callTool(client, 'wait_pull_request', { url: 'https://github.com/eltmon/overdeck', until: 'checks' })).isError).toBe(true);
    expect(api.calls).toEqual([]);
  });

  it('wait_ci names the commit it settled on in next, so a newer push does not move the wait', async () => {
    const api = fakeApi({ 'GET /api/github/ci/eltmon/overdeck/wait?timeoutMs=50000': { status: 200, json: { status: 'pending', ci: { sha: SHA } } } });
    const client = await connectClient(api, ['read:state'], true, PR_WAIT_TOOLS);
    expect(resultJson(await callTool(client, 'wait_ci', { repository: 'eltmon/overdeck' }))).toEqual({
      status: 'pending', ci: { sha: SHA }, next: { tool: 'wait_ci', arguments: { repository: 'eltmon/overdeck', commit: SHA } },
    });
  });

  it('wait_ci sends the branch and commit, and refuses a repository that is not owner/repo', async () => {
    const answer = { status: 'done', outcome: 'superseded', reason: 'ci-superseded', supersededBy: 'b'.repeat(40) };
    const api = fakeApi({ [`GET /api/github/ci/eltmon/overdeck/wait?timeoutMs=50000&branch=main&sha=${SHA}`]: { status: 200, json: answer } });
    const client = await connectClient(api, ['read:state'], true, PR_WAIT_TOOLS);
    expect(resultJson(await callTool(client, 'wait_ci', { repository: 'eltmon/overdeck', branch: 'main', commit: SHA }))).toEqual(answer);
    expect((await callTool(client, 'wait_ci', { repository: 'overdeck' })).isError).toBe(true);
  });

  it('watch_pull_request no longer promises a polling interval', () => {
    expect(PR_WATCH_TOOLS.find((tool) => tool.name === 'watch_pull_request')?.description).not.toContain('once a minute');
  });
});
