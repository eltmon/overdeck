/** PAN-5683 WI-3: list_skill_packs proxies GET /api/skills/packs/available. */
import { describe, expect, it } from 'vitest';

import { SKILL_PACK_TOOLS } from '../../../../src/lib/mcp/tools-skill-packs.js';
import { callTool, connectClient, fakeApi, resultJson, resultText } from './harness.js';

describe('MCP skill-pack tools (PAN-5683 WI-3)', () => {
  it('exports list_skill_packs, preview_skill_pack, add_skill_pack and set_skill_pack', () => {
    expect(SKILL_PACK_TOOLS.map((tool) => tool.name)).toEqual(['list_skill_packs', 'preview_skill_pack', 'add_skill_pack', 'set_skill_pack']);
  });

  it('calls GET /api/skills/packs/available with no body and returns the fake JSON', async () => {
    const api = fakeApi({
      'GET /api/skills/packs/available': { status: 200, json: { packs: [{ id: 'remotion' }], groups: [{ name: 'video' }] } },
    });
    const client = await connectClient(api, ['read:state']);
    expect(resultJson(await callTool(client, 'list_skill_packs'))).toEqual({ packs: [{ id: 'remotion' }], groups: [{ name: 'video' }] });
    expect(api.calls).toEqual([{ method: 'GET', path: '/api/skills/packs/available' }]);
  });

  it('passes query as q and returns the route JSON (PAN-6152)', async () => {
    const json = { packs: [{ id: 'pstack', skills: ['pstack/unslop'] }], groups: [] };
    const api = fakeApi({ 'GET /api/skills/packs/available?q=poteto': { status: 200, json } });
    const client = await connectClient(api, ['read:state']);
    expect(resultJson(await callTool(client, 'list_skill_packs', { query: 'poteto' }))).toEqual(json);
    expect(api.calls).toEqual([{ method: 'GET', path: '/api/skills/packs/available?q=poteto' }]);
  });

  it('encodes a query with spaces and rejects a non-string query', async () => {
    const api = fakeApi({ 'GET /api/skills/packs/available?q=garry%20tan': { status: 200, json: { packs: [], groups: [] } } });
    const client = await connectClient(api, ['read:state']);
    await callTool(client, 'list_skill_packs', { query: 'garry tan' });
    expect(api.calls).toEqual([{ method: 'GET', path: '/api/skills/packs/available?q=garry%20tan' }]);
    const bad = await callTool(client, 'list_skill_packs', { query: 5 });
    expect(bad.isError).toBe(true);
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

describe('preview_skill_pack (PAN-5683 WI-4)', () => {
  it('sends only { id }, even when the call passes url and ref too', async () => {
    const api = fakeApi({
      'POST /api/skills/packs/preview': { status: 200, json: { preview: { id: 'remotion', commit: 'a'.repeat(40) } } },
    });
    const client = await connectClient(api, ['operate']);
    const result = await callTool(client, 'preview_skill_pack', { id: 'remotion', url: 'https://x', ref: 'main' });
    expect(resultJson(result)).toEqual({ preview: { id: 'remotion', commit: 'a'.repeat(40) } });
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/skills/packs/preview', body: { id: 'remotion' } }]);
  });

  it('refuses a missing id and makes no request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, ['operate']);
    const result = await callTool(client, 'preview_skill_pack', {});
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('id is required and must be a non-empty string');
    expect(api.calls).toEqual([]);
  });

  it('maps a 409 exists to the route text plus the exists hint', async () => {
    const api = fakeApi({
      'POST /api/skills/packs/preview': { status: 409, json: { error: 'pack remotion is already added', code: 'exists' } },
    });
    const client = await connectClient(api, ['operate']);
    const result = await callTool(client, 'preview_skill_pack', { id: 'remotion' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('HTTP 409: pack remotion is already added (code: exists) The pack is already added; turn it on with set_skill_pack.');
  });

  it('keeps the route\'s CLI command in the text for a 422 not-addable answer', async () => {
    const api = fakeApi({
      'POST /api/skills/packs/preview': {
        status: 422,
        json: { error: 'mattpocock is not dashboard-addable; run pan skills pack add mattpocock', code: 'not-addable' },
      },
    });
    const client = await connectClient(api, ['operate']);
    const result = await callTool(client, 'preview_skill_pack', { id: 'mattpocock' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('HTTP 422: mattpocock is not dashboard-addable; run pan skills pack add mattpocock (code: not-addable)');
  });
});

describe('skills from npm packages (PAN-7837)', () => {
  it('pass the reason and the page on, for preview and add', async () => {
    const json = { error: 'Only a person can confirm this. Ask the user to open Skills in the settings.', code: 'person-needed' };
    const api = fakeApi({
      'POST /api/skills/packs/preview': { status: 403, json },
      'POST /api/skills/packs': { status: 403, json },
    });
    const client = await connectClient(api, ['operate']);
    for (const result of [
      await callTool(client, 'preview_skill_pack', { id: 'tanstack' }),
      await callTool(client, 'add_skill_pack', { id: 'tanstack', commit: 'a'.repeat(40) }),
    ]) {
      expect(result.isError).toBe(true);
      expect(resultText(result)).toBe(`HTTP 403: ${json.error} (code: person-needed)`);
    }
    const { tools } = await client.listTools();
    for (const name of ['preview_skill_pack', 'add_skill_pack']) {
      expect(tools.find((tool) => tool.name === name)?.description).toContain('need a person');
    }
  });
});

describe('add_skill_pack (PAN-5683 WI-5)', () => {
  const commit = 'a'.repeat(40);

  it('sends only { id, commit }, even when the call passes url and adapter too, and returns the route JSON', async () => {
    const api = fakeApi({
      'POST /api/skills/packs': { status: 201, json: { added: true, preview: { id: 'remotion', commit } } },
    });
    const client = await connectClient(api, ['operate']);
    const result = await callTool(client, 'add_skill_pack', { id: 'remotion', commit, url: 'https://x', adapter: 'plain' });
    expect(resultJson(result)).toEqual({ added: true, preview: { id: 'remotion', commit } });
    expect(api.calls).toEqual([{ method: 'POST', path: '/api/skills/packs', body: { id: 'remotion', commit } }]);
  });

  it('refuses a short commit and makes no request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, ['operate']);
    const result = await callTool(client, 'add_skill_pack', { id: 'remotion', commit: 'abc123' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('commit must be the 40-hex commit preview_skill_pack returned');
    expect(api.calls).toEqual([]);
  });

  it('maps a 409 commit-changed to the route text plus the commit-changed hint', async () => {
    const api = fakeApi({
      'POST /api/skills/packs': { status: 409, json: { error: 'pack remotion now resolves main to a different commit', code: 'commit-changed' } },
    });
    const client = await connectClient(api, ['operate']);
    const result = await callTool(client, 'add_skill_pack', { id: 'remotion', commit });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('(code: commit-changed) Call preview_skill_pack again and pass its new commit.');
  });

  it('maps a 409 exists to the exists hint', async () => {
    const api = fakeApi({
      'POST /api/skills/packs': { status: 409, json: { error: 'pack remotion is already added', code: 'exists' } },
    });
    const client = await connectClient(api, ['operate']);
    const result = await callTool(client, 'add_skill_pack', { id: 'remotion', commit });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('(code: exists) The pack is already added; turn it on with set_skill_pack.');
  });

  it('description says adding trusts the commit and turns nothing on', () => {
    const tool = SKILL_PACK_TOOLS.find((t) => t.name === 'add_skill_pack')!;
    expect(tool.description).toContain('trusts that commit');
    expect(tool.description).toContain('turns nothing on');
  });
});

describe('set_skill_pack (PAN-5683 WI-6)', () => {
  it('sends a global group toggle', async () => {
    const api = fakeApi({ 'PUT /api/skills/overrides': { status: 200, json: { ok: true } } });
    const client = await connectClient(api, ['operate']);
    await callTool(client, 'set_skill_pack', { group: 'video', state: 'on' });
    expect(api.calls).toEqual([{ method: 'PUT', path: '/api/skills/overrides', body: { level: 'global', group: 'video', enabled: true } }]);
  });

  it('sends a project inherit and an issue off toggle', async () => {
    const api = fakeApi({ 'PUT /api/skills/overrides': { status: 200, json: { ok: true } } });
    const client = await connectClient(api, ['operate']);
    await callTool(client, 'set_skill_pack', { pack: 'remotion', state: 'inherit', project: 'myapp' });
    await callTool(client, 'set_skill_pack', { pack: 'remotion', state: 'off', issue: 'PAN-1' });
    expect(api.calls).toEqual([
      { method: 'PUT', path: '/api/skills/overrides', body: { level: 'project', pack: 'remotion', enabled: null, projectKey: 'myapp' } },
      { method: 'PUT', path: '/api/skills/overrides', body: { level: 'issue', pack: 'remotion', enabled: false, issueId: 'PAN-1' } },
    ]);
  });

  it('refuses both pack and group, an invalid state, and both project and issue, each with no request', async () => {
    const api = fakeApi({});
    const client = await connectClient(api, ['operate']);

    const both = await callTool(client, 'set_skill_pack', { pack: 'remotion', group: 'video', state: 'on' });
    expect(resultText(both)).toBe('provide exactly one of pack or group');

    const badState = await callTool(client, 'set_skill_pack', { pack: 'remotion', state: 'yes' });
    expect(resultText(badState)).toBe('state must be on, off or inherit');

    const projectAndIssue = await callTool(client, 'set_skill_pack', { pack: 'remotion', state: 'on', project: 'myapp', issue: 'PAN-1' });
    expect(resultText(projectAndIssue)).toBe('use either project or issue, not both');

    expect(api.calls).toEqual([]);
  });

  it('drops skills and overriddenBelow from the result but keeps packs', async () => {
    const api = fakeApi({
      'PUT /api/skills/overrides': {
        status: 200,
        json: { ok: true, skills: [{ name: 'grilling' }], overriddenBelow: { grilling: { projects: [], issues: [] } }, packs: [{ id: 'remotion' }] },
      },
    });
    const client = await connectClient(api, ['operate']);
    const result = await callTool(client, 'set_skill_pack', { pack: 'remotion', state: 'on' });
    expect(resultJson(result)).toEqual({ ok: true, packs: [{ id: 'remotion' }] });
  });

  it('PAN-6230 FR-3: a project toggle result keeps project and projectName', async () => {
    const api = fakeApi({
      'PUT /api/skills/overrides': { status: 200, json: { ok: true, project: 'od-registry', projectName: 'overdeck', issue: null, skills: [], packs: [{ id: 'remotion' }] } },
    });
    const client = await connectClient(api, ['operate']);
    const result = await callTool(client, 'set_skill_pack', { pack: 'remotion', state: 'on', project: 'od-registry' });
    expect(resultJson(result)).toEqual({ ok: true, project: 'od-registry', projectName: 'overdeck', issue: null, packs: [{ id: 'remotion' }] });
  });

  it('keeps group-not-added in the error text', async () => {
    const api = fakeApi({
      'PUT /api/skills/overrides': { status: 409, json: { error: 'pack group video has packs that are not added: hyperframes', code: 'group-not-added' } },
    });
    const client = await connectClient(api, ['operate']);
    const result = await callTool(client, 'set_skill_pack', { group: 'video', state: 'on' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('(code: group-not-added)');
  });
});

describe('pack id descriptions (PAN-6211 WI-2)', () => {
  const schemaDescription = (name: string, property: string): string => {
    const tool = SKILL_PACK_TOOLS.find((t) => t.name === name)!;
    const properties = (tool.inputSchema as { properties: Record<string, { description: string }> }).properties;
    return properties[property]!.description;
  };

  it('set_skill_pack takes any added pack id', () => {
    expect(schemaDescription('set_skill_pack', 'pack')).toContain('added pack id');
  });

  it('preview_skill_pack and add_skill_pack take a known pack id', () => {
    expect(schemaDescription('preview_skill_pack', 'id')).toContain('known pack id');
    expect(schemaDescription('add_skill_pack', 'id')).toContain('known pack id');
  });

  it('list_skill_packs says it lists custom packs', () => {
    const tool = SKILL_PACK_TOOLS.find((t) => t.name === 'list_skill_packs')!;
    expect(tool.description).toContain('known: false');
    expect(tool.description).toContain('every pack added on this machine');
  });
});
