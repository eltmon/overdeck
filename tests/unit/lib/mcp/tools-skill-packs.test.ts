/** PAN-5683 WI-3: list_skill_packs proxies GET /api/skills/packs/available. */
import { describe, expect, it } from 'vitest';

import { SKILL_PACK_TOOLS } from '../../../../src/lib/mcp/tools-skill-packs.js';
import { callTool, connectClient, fakeApi, resultJson, resultText } from './harness.js';

describe('MCP skill-pack tools (PAN-5683 WI-3)', () => {
  it('exports list_skill_packs', () => {
    expect(SKILL_PACK_TOOLS.map((tool) => tool.name)).toEqual(['list_skill_packs']);
  });

  it('calls GET /api/skills/packs/available with no body and returns the fake JSON', async () => {
    const api = fakeApi({
      'GET /api/skills/packs/available': { status: 200, json: { packs: [{ id: 'remotion' }], groups: [{ name: 'video' }] } },
    });
    const client = await connectClient(api, ['read:state']);
    expect(resultJson(await callTool(client, 'list_skill_packs'))).toEqual({ packs: [{ id: 'remotion' }], groups: [{ name: 'video' }] });
    expect(api.calls).toEqual([{ method: 'GET', path: '/api/skills/packs/available' }]);
  });

  it('maps a 500 with a code to the route text plus the code', async () => {
    const api = fakeApi({
      'GET /api/skills/packs/available': { status: 500, json: { error: 'boom', code: 'internal' } },
    });
    const client = await connectClient(api, ['read:state']);
    const result = await callTool(client, 'list_skill_packs');
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('HTTP 500: boom (code: internal)');
  });

  it('a read:conversations-only token does not list the tool', async () => {
    const client = await connectClient(fakeApi({}), ['read:conversations']);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).not.toContain('list_skill_packs');
  });
});
