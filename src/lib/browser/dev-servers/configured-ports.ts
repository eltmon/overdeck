/**
 * Configured dev-server ports (PAN-6047 WI-2, PRD §5.1).
 *
 * `listPreviewPorts` (moved unchanged from `routes/conversation-preview-ports.ts`, PAN-4650 WI-17)
 * lists the ports `assignPort` gave a workspace (`<projectRoot>/.<name>-ports`, the line whose
 * folder is the workspace folder) and the `port` of each service in the project's workspace
 * config. `stoppedConfiguredPorts` turns the configured ports that no listener holds into
 * `stopped` rows for the dev-server list.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import type { ProjectConfig } from '../../projects.js';
import { canonicalPathAsync, findContainingProjectAsync } from '../../projects/path-containment.js';

export interface PreviewPort {
  port: number;
  label: string;
}

const PORT_FILE = /^\.(.+)-ports$/;

/** The workspace folder (`workspaces/<folder>/…`) a path lies in, or null for the main checkout. */
function workspaceFolderOf(projectRoot: string, cwd: string): string | null {
  const [first, folder] = relative(projectRoot, cwd).split(sep);
  return first === 'workspaces' && folder ? folder : null;
}

async function assignedPorts(projectRoot: string, folder: string): Promise<PreviewPort[]> {
  let names: string[];
  try {
    names = await readdir(projectRoot);
  } catch {
    return [];
  }
  const ports: PreviewPort[] = [];
  for (const name of names) {
    const label = PORT_FILE.exec(name)?.[1];
    if (!label) continue;
    const lines = (await readFile(join(projectRoot, name), 'utf8').catch(() => '')).split('\n');
    for (const line of lines) {
      const [lineFolder, port] = line.split(':');
      if (lineFolder === folder && Number.isInteger(Number(port))) ports.push({ port: Number(port), label });
    }
  }
  return ports;
}

export async function listPreviewPorts(
  cwd: string,
  projects: Array<{ key: string; config: ProjectConfig }>,
): Promise<PreviewPort[]> {
  const found = await findContainingProjectAsync(Object.fromEntries(projects.map(({ key, config }) => [key, config])), cwd);
  if (!found) return [];
  const [, config] = found;
  const root = await canonicalPathAsync(config.path);
  const folder = workspaceFolderOf(root, await canonicalPathAsync(cwd));
  const ports = folder ? await assignedPorts(root, folder) : [];
  for (const service of config.workspace?.services ?? []) {
    if (typeof service.port === 'number') ports.push({ port: service.port, label: service.name });
  }
  const seen = new Set<number>();
  return ports.filter(({ port }) => !seen.has(port) && seen.add(port)).sort((a, b) => a.port - b.port);
}

export interface ConfiguredPortRow {
  readonly port: number;
  readonly label: string;
  readonly status: 'stopped';
  readonly source: 'configured';
}

/** A `stopped` row for each configured port that no listener holds. */
export function stoppedConfiguredPorts(
  ports: ReadonlyArray<PreviewPort>,
  listeningPorts: ReadonlySet<number>,
): ConfiguredPortRow[] {
  return ports
    .filter(({ port }) => !listeningPorts.has(port))
    .map(({ port, label }) => ({ port, label, status: 'stopped', source: 'configured' }));
}
