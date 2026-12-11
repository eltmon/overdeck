/**
 * The project a conversation effectively belongs to (PAN-1577, PAN-6385):
 * the project_key override when set, otherwise the registered project whose
 * path equals or contains the conversation's cwd. The one Node-side copy of
 * this rule; the frontend's twin is resolveEffectiveProjectKey in
 * src/dashboard/frontend/src/components/CommandDeck/projectsData.ts.
 */
import type { ProjectConfig } from '../projects.js';

export interface ProjectEntry { key: string; config: ProjectConfig }
interface ConversationProjectFields {
  cwd: string;
  projectKey: string | null;
  /** A vault browse copy's cwd is another machine's path, never this one's folder (PAN-6385 CodeRabbit). */
  origin?: 'local' | 'vault';
}

/** Strips trailing `/`s, keeping a root path of `/` as `/` rather than empty. */
function stripTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 1 && path[end - 1] === '/') end -= 1;
  return path.slice(0, end);
}

export function isPathInside(cwd: string, root: string): boolean {
  const normalizedCwd = stripTrailingSlashes(cwd);
  const normalizedRoot = stripTrailingSlashes(root);
  if (normalizedRoot === '/') return normalizedCwd.startsWith('/');
  return normalizedCwd === normalizedRoot || normalizedCwd.startsWith(`${normalizedRoot}/`);
}

export function resolveEffectiveProjectKey(conv: ConversationProjectFields, projects: readonly ProjectEntry[]): string | null {
  if (conv.projectKey) return conv.projectKey;
  return projects.find(({ config }) => config.path && isPathInside(conv.cwd, config.path))?.key ?? null;
}

export interface ConversationProject {
  key: string;
  /** projects.yaml `name`; null when the key is not registered. */
  name: string | null;
  source: 'assigned' | 'folder';
  registered: boolean;
  /** The registered project's path; null when not registered. */
  path: string | null;
  folderOutsideProject: boolean;
}

export function describeConversationProject(conv: ConversationProjectFields, projects: readonly ProjectEntry[]): ConversationProject | null {
  const key = resolveEffectiveProjectKey(conv, projects);
  if (!key) return null;
  const entry = projects.find((p) => p.key === key);
  const path = entry?.config.path || null;
  return {
    key,
    name: entry ? entry.config.name || key : null,
    source: conv.projectKey ? 'assigned' : 'folder',
    registered: Boolean(entry),
    path,
    folderOutsideProject: conv.origin !== 'vault' && path !== null && !isPathInside(conv.cwd, path),
  };
}
