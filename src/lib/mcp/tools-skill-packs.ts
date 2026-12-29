/**
 * Skill-pack MCP tools (PAN-5683): each tool proxies one existing dashboard
 * route (`skill-packs.ts`, `skill-overrides.ts`). Preview and add accept known
 * pack ids only; set accepts any added pack (PAN-6211). The trust step is
 * preview, then add at the previewed commit (`preview_skill_pack`,
 * `add_skill_pack`). Skills from npm packages need a person: both answer the
 * route's `person-needed`, which names the page (PAN-7837).
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import type { DashboardApiResponse } from './dashboard-api.js';
import { errorResult, isOk, jsonResult, optionalString, requiredString, type OverdeckTool } from './tool.js';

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
  title: 'List skill packs',
  description: 'List the skill packs and pack groups: every known pack and every pack added on this machine (known: false marks a custom pack added from any git url), which are added, which you can add (dashboardAddable), and the CLI command for the rest. Pass query to find packs by name, author or alias (for example poteto finds pstack) or by skill name; each returned pack then lists its matching skill ids. notes names tools that have no pack yet (for example tailwind). Use it before preview_skill_pack, and before you tell the operator a named skill is unavailable.',
  scope: 'read:state',
  audience: 'any',
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Find packs by id, name, author or alias (for example poteto), or by skill name; each returned pack lists its matching skill ids.',
      },
    },
  },
  async run(args, ctx) {
    const query = optionalString(args, 'query');
    if (!query.ok) return query.error;
    const text = query.value?.trim();
    const path = text ? `/api/skills/packs/available?q=${encodeURIComponent(text)}` : '/api/skills/packs/available';
    return skillPackRouteResult(await ctx.api.request('GET', path));
  },
};

const KNOWN_PACK_ID_PROPERTY = { type: 'string', description: 'A known pack id from list_skill_packs, such as remotion.' } as const;
const ADDED_PACK_ID_PROPERTY = {
  type: 'string',
  description: 'An added pack id from list_skill_packs (a known pack or a custom pack), such as remotion.',
} as const;

const previewSkillPack: OverdeckTool = {
  name: 'preview_skill_pack',
  title: 'Preview skill pack',
  description: 'Fetch a known skill pack and show what adding it would trust: commit, license, skills, executables, MCP servers and disclosure. Registers nothing; pass the returned commit to add_skill_pack. Skills that come with npm packages (tanstack) need a person: the call fails with person-needed and names the dashboard page to give the operator.',
  scope: 'operate',
  audience: 'any',
  fencedForIsolated: true,
  inputSchema: { type: 'object', properties: { id: KNOWN_PACK_ID_PROPERTY }, required: ['id'] },
  async run(args, ctx) {
    const id = requiredString(args, 'id');
    if (!id.ok) return id.error;
    return skillPackRouteResult(await ctx.api.request('POST', '/api/skills/packs/preview', { id: id.value }));
  },
};

const addSkillPack: OverdeckTool = {
  name: 'add_skill_pack',
  title: 'Add skill pack',
  description: 'Add a known skill pack at the commit preview_skill_pack returned. Adding trusts that commit and turns nothing on; use set_skill_pack or add_skills next. Skills that come with npm packages (tanstack) need a person: the call fails with person-needed and names the dashboard page to give the operator.',
  scope: 'operate',
  audience: 'any',
  fencedForIsolated: true,
  inputSchema: {
    type: 'object',
    properties: { id: KNOWN_PACK_ID_PROPERTY, commit: { type: 'string', description: 'The 40-hex commit preview_skill_pack returned.' } },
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

const STATE_TO_ENABLED: Record<string, boolean | null> = { on: true, off: false, inherit: null };

/** D-11: drops `skills` and `overriddenBelow` from an object result; a non-object passes through unchanged. */
function trimOverrides(json: unknown): unknown {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return json;
  const { skills, overriddenBelow, ...rest } = json as Record<string, unknown>;
  return rest;
}

const setSkillPack: OverdeckTool = {
  name: 'set_skill_pack',
  title: 'Set skill pack state',
  description: 'Turn an added skill pack, or every pack of a pack group, on, off or back to inherit: for this machine (omit project and issue), one project, or one issue. Applies at each agent\'s next launch; to load skills into a running conversation now, use add_skills.',
  scope: 'operate',
  audience: 'any',
  fencedForIsolated: true,
  inputSchema: {
    type: 'object',
    properties: {
      pack: ADDED_PACK_ID_PROPERTY,
      group: { type: 'string', description: 'A pack group name, such as video.' },
      state: { type: 'string', enum: ['on', 'off', 'inherit'], description: 'on, off or inherit.' },
      project: { type: 'string', description: 'A registered project key.' },
      issue: { type: 'string', description: 'An issue id, such as PAN-123.' },
    },
    required: ['state'],
  },
  async run(args, ctx) {
    const pack = optionalString(args, 'pack');
    if (!pack.ok) return pack.error;
    const group = optionalString(args, 'group');
    if (!group.ok) return group.error;
    if ((pack.value === undefined) === (group.value === undefined)) return errorResult('provide exactly one of pack or group');

    const state = requiredString(args, 'state');
    if (!state.ok) return state.error;
    if (!(state.value in STATE_TO_ENABLED)) return errorResult('state must be on, off or inherit');

    const project = optionalString(args, 'project');
    if (!project.ok) return project.error;
    const issue = optionalString(args, 'issue');
    if (!issue.ok) return issue.error;
    if (project.value !== undefined && issue.value !== undefined) return errorResult('use either project or issue, not both');

    const body: Record<string, unknown> = {
      level: project.value !== undefined ? 'project' : issue.value !== undefined ? 'issue' : 'global',
      ...(pack.value !== undefined ? { pack: pack.value } : { group: group.value }),
      enabled: STATE_TO_ENABLED[state.value],
      ...(project.value !== undefined ? { projectKey: project.value } : {}),
      ...(issue.value !== undefined ? { issueId: issue.value } : {}),
    };
    return skillPackRouteResult(await ctx.api.request('PUT', '/api/skills/overrides', body), trimOverrides);
  },
};

export const SKILL_PACK_TOOLS: readonly OverdeckTool[] = [listSkillPacks, previewSkillPack, addSkillPack, setSkillPack];
