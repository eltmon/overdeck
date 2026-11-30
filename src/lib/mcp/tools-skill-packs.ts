/**
 * Skill-pack MCP tools (PAN-5683): each tool proxies one existing dashboard
 * route (`skill-packs.ts`, `skill-overrides.ts`). The routes accept known
 * pack ids only; the trust step is preview, then add at the previewed
 * commit (`preview_skill_pack`, `add_skill_pack`).
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import type { DashboardApiResponse } from './dashboard-api.js';
import { errorResult, isOk, jsonResult, requiredString, type OverdeckTool } from './tool.js';

const COMMIT_CHANGED_HINT = ' Call preview_skill_pack again and pass its new commit.';
const EXISTS_HINT = ' The pack is already added; turn it on with set_skill_pack.';
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

/** 2xx -> `jsonResult(project(json))`; otherwise the route error text plus its `code` and a hint for two known codes. */
export function skillPackRouteResult(response: DashboardApiResponse, project: (json: unknown) => unknown = (json) => json): CallToolResult {
  if (isOk(response)) return jsonResult(project(response.json));
  const body = response.json && typeof response.json === 'object' ? (response.json as Record<string, unknown>) : {};
  const error = typeof body['error'] === 'string' ? body['error'] : 'request failed';
  const code = typeof body['code'] === 'string' ? body['code'] : undefined;
  const codeSuffix = code ? ` (code: ${code})` : '';
  const hint = code === 'commit-changed' ? COMMIT_CHANGED_HINT : code === 'exists' ? EXISTS_HINT : '';
  return errorResult(`HTTP ${response.status}: ${error}${codeSuffix}${hint}`);
}

const listSkillPacks: OverdeckTool = {
  name: 'list_skill_packs',
  description: 'List the known skill packs and pack groups: which are added, which you can add (dashboardAddable), and the CLI command for the rest. Use it before preview_skill_pack.',
  scope: 'read:state',
  audience: 'any',
  inputSchema: { type: 'object', properties: {} },
  async run(_args, ctx) {
    return skillPackRouteResult(await ctx.api.request('GET', '/api/skills/packs/available'));
  },
};

const PACK_ID_PROPERTY = { type: 'string', description: 'A known pack id from list_skill_packs, such as remotion.' } as const;

const previewSkillPack: OverdeckTool = {
  name: 'preview_skill_pack',
  description: 'Fetch a known skill pack and show what adding it would trust: commit, license, skills, executables, MCP servers and disclosure. Registers nothing; pass the returned commit to add_skill_pack.',
  scope: 'operate',
  audience: 'any',
  inputSchema: { type: 'object', properties: { id: PACK_ID_PROPERTY }, required: ['id'] },
  async run(args, ctx) {
    const id = requiredString(args, 'id');
    if (!id.ok) return id.error;
    return skillPackRouteResult(await ctx.api.request('POST', '/api/skills/packs/preview', { id: id.value }));
  },
};

const addSkillPack: OverdeckTool = {
  name: 'add_skill_pack',
  description: 'Add a known skill pack at the commit preview_skill_pack returned. Adding trusts that commit and turns nothing on; use set_skill_pack or add_skills next.',
  scope: 'operate',
  audience: 'any',
  inputSchema: {
    type: 'object',
    properties: { id: PACK_ID_PROPERTY, commit: { type: 'string', description: 'The 40-hex commit preview_skill_pack returned.' } },
    required: ['id', 'commit'],
  },
  async run(args, ctx) {
    const id = requiredString(args, 'id');
    if (!id.ok) return id.error;
    const commit = requiredString(args, 'commit');
    if (!commit.ok) return commit.error;
    if (!COMMIT_PATTERN.test(commit.value)) return errorResult('commit must be the 40-hex commit preview_skill_pack returned');
    return skillPackRouteResult(await ctx.api.request('POST', '/api/skills/packs', { id: id.value, commit: commit.value }));
  },
};

export const SKILL_PACK_TOOLS: readonly OverdeckTool[] = [listSkillPacks, previewSkillPack, addSkillPack];
