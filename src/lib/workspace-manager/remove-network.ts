import { join } from 'node:path';

import { removeDnsEntry } from '../dns.js';
import { deleteHumeConfig } from '../hume.js';
import { removeTunnelIngress } from '../tunnel.js';
import { getDefaultWorkspaceConfig, replacePlaceholders } from '../workspace-config.js';
import { createWorkspacePlaceholders } from '../workspace/devcontainer-renderer.js';
import type { WorkspaceRemoveOptions } from './types.js';
import { releasePort } from './worktree-ops.js';

/** What a workspace has outside of its folder: DNS names, tunnel entries, a Hume config and ports. Gives one line per thing it removed. */
export async function removeWorkspaceNetwork(
  projectConfig: WorkspaceRemoveOptions['projectConfig'],
  featureName: string,
  workspacePath: string,
): Promise<string[]> {
  const workspaceConfig = projectConfig.workspace || getDefaultWorkspaceConfig();
  const featureFolder = `feature-${featureName}`;
  const steps: string[] = [];

  // Remove DNS entries
  if (workspaceConfig.dns) {
    const placeholders = createWorkspacePlaceholders(projectConfig, featureName, workspacePath);

    const dnsMethod = workspaceConfig.dns.sync_method || 'wsl2hosts';
    for (const entryPattern of workspaceConfig.dns.entries) {
      const hostname = replacePlaceholders(entryPattern, placeholders);
      if (removeDnsEntry(dnsMethod, hostname)) {
        steps.push(`Removed DNS entry: ${hostname}`);
      }
    }
  }

  // Remove Cloudflare tunnel entries
  if (workspaceConfig.tunnel) {
    const placeholders = createWorkspacePlaceholders(projectConfig, featureName, workspacePath);
    const tunnelResult = await removeTunnelIngress(workspaceConfig.tunnel, placeholders);
    steps.push(...tunnelResult.steps);
  }

  // Remove Hume EVI config
  if (workspaceConfig.hume) {
    const placeholders = createWorkspacePlaceholders(projectConfig, featureName, workspacePath);
    const humeResult = await deleteHumeConfig(workspaceConfig.hume, placeholders, {
      project: { key: projectConfig.name, config: projectConfig },
    });
    steps.push(...humeResult.steps);
  }

  // Release ports
  if (workspaceConfig.ports) {
    for (const [portName] of Object.entries(workspaceConfig.ports)) {
      const portFile = join(projectConfig.path, `.${portName}-ports`);
      if (releasePort(portFile, featureFolder)) {
        steps.push(`Released ${portName} port`);
      }
    }
  }

  return steps;
}
