/**
 * The Claude Code settings a pipeline role adds to a launch (PAN-7457): the
 * skills that show only their name, and the MCP servers of trackers that the
 * project does not use. `./role-profile.ts` holds the role lists.
 *
 * Every function here throws when it cannot resolve something. The callers fail
 * open: they print one warning, and the agent starts without the role settings.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { tryResolveProjectTrackerType } from '../project-tracker-type.js';
import type { ProjectConfig } from '../projects.js';
import { parseProjectMcpServers } from '../projects/project-mcp.js';
import { listSkillCatalog } from './catalog.js';
import { findProject } from './issue-file.js';
import { claudeSkillSettingsJson, loadLaunchLayers, resolveLaunchDisabledSkills } from './launch.js';
import { resolveLaunchScope, type LaunchSkillContext } from './launch-scope.js';
import { explicitlyOnSkillNames, isCoreSkill } from './resolve.js';
import { CLAUDE_BUILTIN_SKILLS, ROLE_SKILLS, type PipelineRole } from './role-profile.js';

export interface RoleLaunchSettings {
  nameOnly: string[];
  deniedMcpServers: Array<{ serverUrl: string }>;
}

/**
 * Trackers whose hosted MCP server does nothing but tracker work. GitHub and GitLab
 * also hold the code, and Rally has no known URL, so those are never denied.
 */
const TRACKER_MCP_URLS = {
  linear: 'https://mcp.linear.app/*',
  jira: 'https://mcp.atlassian.com/*',
} as const;

/** The names under `skillOverrides` in one Claude settings file; none when the file does not exist. */
async function settingsSkillNames(path: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const overrides = (JSON.parse(text) as { skillOverrides?: unknown } | null)?.skillOverrides;
  return overrides && typeof overrides === 'object' ? Object.keys(overrides) : [];
}

/** `--settings` beats a person's own value for the same skill, so the names they set themselves are left out. */
async function personalSkillNames(cwd: string): Promise<string[]> {
  const names = await Promise.all([
    join(homedir(), '.claude', 'settings.json'),
    join(cwd, '.claude', 'settings.json'),
    join(cwd, '.claude', 'settings.local.json'),
  ].map(settingsSkillNames));
  return names.flat();
}

function hostOf(url: string): string | null {
  return URL.canParse(url) ? new URL(url).hostname : null;
}

/** The hosted servers of the trackers this project does not use; none when its tracker is unknown. */
function deniedTrackerServers(projectKey: string, project: ProjectConfig): Array<{ serverUrl: string }> {
  const own = tryResolveProjectTrackerType(project);
  if (own === null) return [];
  // The launch itself reports invalid `mcp_servers` entries.
  const declared = Object.values(parseProjectMcpServers(project.mcp_servers, projectKey, () => {}));
  const declaredHosts = new Set(declared.flatMap(server => (server.type === 'http' ? [hostOf(server.url)] : [])));
  return Object.entries(TRACKER_MCP_URLS)
    .filter(([tracker, url]) => tracker !== own && !declaredHosts.has(hostOf(url)))
    .map(([, serverUrl]) => ({ serverUrl }));
}

/** `hidden` holds the skills this launch turns off; they stay `off`. */
export async function resolveRoleLaunchSettings(
  ctx: LaunchSkillContext,
  role: PipelineRole,
  hidden: readonly string[],
): Promise<RoleLaunchSettings> {
  const { projectKey } = await resolveLaunchScope(ctx);
  const project = projectKey ? await findProject(projectKey) : null;
  const [catalog, layers, personal] = await Promise.all([
    listSkillCatalog({ projectRoot: project?.path }),
    loadLaunchLayers(ctx),
    personalSkillNames(ctx.cwd),
  ]);
  const keep = new Set([
    ...ROLE_SKILLS[role],
    ...hidden,
    ...explicitlyOnSkillNames(layers),
    ...personal,
    ...catalog.filter(entry => entry.projectSkill || entry.userInvoked).map(entry => entry.name),
  ]);
  const names = new Set([...catalog.map(entry => entry.name), ...CLAUDE_BUILTIN_SKILLS]);
  return {
    nameOnly: [...names].filter(name => !isCoreSkill(name) && !keep.has(name)).sort((a, b) => a.localeCompare(b)),
    deniedMcpServers: projectKey && project ? deniedTrackerServers(projectKey, project) : [],
  };
}

/** The whole `--settings` JSON of a role, for a launch that has no launcher script (`pan spawn`). */
export async function roleSettingsJson(ctx: LaunchSkillContext, role: PipelineRole): Promise<string> {
  const hidden = await resolveLaunchDisabledSkills(ctx);
  return claudeSkillSettingsJson(hidden, await resolveRoleLaunchSettings(ctx, role, hidden));
}
