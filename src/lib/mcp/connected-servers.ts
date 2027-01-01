/**
 * The https MCP servers of one project, and of the skill packs that are on for it, with their credentials filled in.
 * For Overdeck itself, which calls them for managed bots (PAN-8189) and keeps them from others (PAN-8213).
 */
import { getProjectSync } from '../projects.js';
import { canonicalPath } from '../projects/path-containment.js';
import { resolveProjectMcpServers } from '../projects/project-mcp.js';
import type { RemoteMcpServer } from './remote-tools.js';

export interface ConnectedServer {
  /** The name it has in the project or the pack. */
  readonly vendor: string;
  readonly server: RemoteMcpServer;
}

export function projectRoot(projectKey: string): string | null {
  const path = getProjectSync(projectKey)?.path;
  return path ? canonicalPath(path) : null;
}

/** The servers as they are now, and why others cannot be used. Never says a value. */
export async function connectedServers(projectKey: string): Promise<{ readonly servers: readonly ConnectedServer[]; readonly problems: readonly string[] }> {
  const cwd = projectRoot(projectKey);
  if (!cwd) return { servers: [], problems: [] };
  // The two resolvers explain what they leave out, and never write a value into it.
  const problems: string[] = [];
  const warn = (line: string): void => void problems.push(line.replace(/^\[[a-z-]+\] /, ''));
  const project = await resolveProjectMcpServers({ cwd, reservedNames: [], warn });
  const own = project.projectKey === projectKey ? project.servers : {};
  const { resolveLaunchPackMcpServers } = await import('../skill-overrides/launch-pack-mcp.js');
  const packs = await resolveLaunchPackMcpServers({ cwd, reservedNames: Object.keys(own), warn });
  const servers: ConnectedServer[] = [];
  for (const [vendor, server] of Object.entries({ ...packs, ...own })) {
    if (server.type === 'http') servers.push({ vendor, server: { url: server.url, headers: server.headers } });
    else problems.push(`${projectKey}: server ${vendor} is a program on this computer. A bot can use only a server with a web address.`);
  }
  return { servers, problems };
}
