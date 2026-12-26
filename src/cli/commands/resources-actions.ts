/**
 * PAN-5845: `pan resources stop | release | release-finished` — the Resources
 * page actions from the CLI (PAN-5846 adds the disk reclaim verbs), through the same resource action door
 * (preview → confirm token → execute) as the dashboard dialog, so the merge
 * refusal and the "target must be on the page" rule apply here too (D12).
 *
 * Without `--yes` a verb prints the preview and changes nothing. With
 * `--yes` it previews, then executes the preview's token. `pan kill` is
 * unchanged.
 */
import type { Command } from 'commander';
import {
  RESOURCE_ACTION_CATALOG,
  RESOURCE_ACTION_EXECUTE_ENDPOINT,
  RESOURCE_ACTION_PREVIEW_ENDPOINT,
  type ResourceActionExecuteResult,
  type ResourceActionId,
  type ResourceActionPreview,
  type ResourceActionRequestItem,
} from '@overdeck/contracts';

import { exitCli } from '../exit.js';
import { callDashboard, errorText, isDashboardUnreachable } from './dashboard-call.js';

export interface ResourceActionOptions {
  yes?: boolean;
  json?: boolean;
}

export interface ResourceActionCliDeps {
  callDashboard: typeof callDashboard;
  out: (line: string) => void;
  err: (line: string) => void;
}

const DEFAULT_DEPS: ResourceActionCliDeps = {
  callDashboard,
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

/** Decimal units, as `docker` and `df -H` print them. */
function formatDiskBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  if (bytes >= 1e3) return `${Math.round(bytes / 1e3)} kB`;
  return `${bytes} B`;
}

function printPreview(preview: ResourceActionPreview, out: (line: string) => void): void {
  out(preview.title);
  for (const item of preview.items) {
    out(`  ${item.label}${item.lastActivity ? `  (last activity ${item.lastActivity})` : ''}`);
    if (item.refusal) out(`    ↳ ${item.refusal}`);
  }
  if (preview.diskBytesFreed > 0) out(`Frees ${formatDiskBytes(preview.diskBytesFreed)} on disk`);
  if (preview.whatHappens.length > 0) {
    out('What happens:');
    for (const line of preview.whatHappens) out(`  - ${line}`);
  }
}

/** Preview, and with `--yes` execute, one resource action. Resolves the exit code. */
export async function runResourceAction(
  items: ResourceActionRequestItem[],
  options: ResourceActionOptions,
  deps: ResourceActionCliDeps = DEFAULT_DEPS,
): Promise<number> {
  try {
    const previewResponse = await deps.callDashboard(RESOURCE_ACTION_PREVIEW_ENDPOINT, { method: 'POST', body: { items } });
    if (!previewResponse.ok) {
      deps.err(await errorText(previewResponse));
      return 1;
    }
    const preview = await previewResponse.json() as ResourceActionPreview;

    if (!options.yes) {
      if (options.json) deps.out(JSON.stringify(preview, null, 2));
      else {
        printPreview(preview, deps.out);
        deps.out(`Nothing was changed. Run again with --yes to ${preview.confirmLabel.toLowerCase()}.`);
      }
      return 0;
    }

    if (preview.confirmToken === null) {
      if (options.json) deps.out(JSON.stringify({ preview, execute: null }, null, 2));
      else {
        printPreview(preview, deps.out);
        deps.err('Nothing to do: every target was refused.');
      }
      return 1;
    }

    if (!options.json) printPreview(preview, deps.out);
    const executeResponse = await deps.callDashboard(RESOURCE_ACTION_EXECUTE_ENDPOINT, {
      method: 'POST',
      body: { confirmToken: preview.confirmToken },
    });
    if (!executeResponse.ok) {
      deps.err(await errorText(executeResponse));
      return 1;
    }
    const result = await executeResponse.json() as ResourceActionExecuteResult;
    if (options.json) deps.out(JSON.stringify({ preview, execute: result }, null, 2));
    else for (const item of result.items) deps.out(`${item.outcome}  ${item.label}${item.error ? `: ${item.error}` : ''}`);
    return result.ok ? 0 : 1;
  } catch (error) {
    if (isDashboardUnreachable(error)) {
      deps.err('The dashboard is not running. Start it with pan up.');
      return 1;
    }
    throw error;
  }
}

/** The subcommand name under `pan resources`: the catalog's `panVerb` without its leading `resources`. */
function verbName(panVerb: string): string {
  return panVerb.split(' ').slice(1).join(' ');
}

export function registerResourceActionCommands(resources: Command): void {
  const run = async (items: ResourceActionRequestItem[], options: ResourceActionOptions) => {
    await exitCli(await runResourceAction(items, options));
  };

  resources
    .command(`${verbName(RESOURCE_ACTION_CATALOG['agent-stop'].panVerb)} <target>`)
    .description('Stop a live agent or conversation shown on the Resources page (preview; --yes to run)')
    .option('--yes', 'Run the action after the preview')
    .option('--json', 'Output as JSON')
    .action((target: string, options: ResourceActionOptions) => run([{ action: 'agent-stop', target }], options));

  resources
    .command(`${verbName(RESOURCE_ACTION_CATALOG['agent-release'].panVerb)} <target>`)
    .description('Release a finished session shown on the Resources page (preview; --yes to run)')
    .option('--yes', 'Run the action after the preview')
    .option('--json', 'Output as JSON')
    .action((target: string, options: ResourceActionOptions) => run([{ action: 'agent-release', target }], options));

  resources
    .command(verbName(RESOURCE_ACTION_CATALOG['finished-release-all'].panVerb))
    .description('Release every finished session on the Resources page, except those of merging issues (preview; --yes to run)')
    .option('--yes', 'Run the action after the preview')
    .option('--json', 'Output as JSON')
    .action((options: ResourceActionOptions) => run([{ action: 'finished-release-all' }], options));

  // PAN-5846: disk reclaim verbs. Each previews until --yes, like the verbs above.
  const untargeted: Array<{ action: ResourceActionId; description: string }> = [
    { action: 'reclaim-docker-volumes', description: 'Prune anonymous Docker volumes shown on the Resources page (preview; --yes to run)' },
    { action: 'reclaim-docker-images', description: 'Prune unused Docker images shown on the Resources page (preview; --yes to run)' },
    { action: 'reclaim-docker-build-cache', description: 'Prune Docker build cache shown on the Resources page (preview; --yes to run)' },
    { action: 'reclaim-cache-npm', description: "Run npm's own cache clean for the npm cache shown on the Resources page (preview; --yes to run)" },
    { action: 'reclaim-cache-bun', description: "Run bun's own cache clean for the bun cache shown on the Resources page (preview; --yes to run)" },
    { action: 'reclaim-cache-uv', description: "Run uv's own cache clean for the uv cache shown on the Resources page (preview; --yes to run)" },
  ];
  resources
    .command(`${verbName(RESOURCE_ACTION_CATALOG['reclaim-venv'].panVerb)} <target>`)
    .description("Delete a closed issue's workspace .venv shown on the Resources page; target is an entry id, issue id or path (preview; --yes to run)")
    .option('--yes', 'Run the action after the preview')
    .option('--json', 'Output as JSON')
    .action((target: string, options: ResourceActionOptions) => run([{ action: 'reclaim-venv', target }], options));

  resources
    .command(`${verbName(RESOURCE_ACTION_CATALOG['remove-kept-volume'].panVerb)} <target>`)
    .description('Remove a Docker volume that Overdeck kept after a clean-up; target is an entry id or volume name shown on the Resources page (preview; --yes to run)')
    .option('--yes', 'Run the action after the preview')
    .option('--json', 'Output as JSON')
    .action((target: string, options: ResourceActionOptions) => run([{ action: 'remove-kept-volume', target }], options));

  for (const { action, description } of untargeted) {
    resources
      .command(verbName(RESOURCE_ACTION_CATALOG[action].panVerb))
      .description(description)
      .option('--yes', 'Run the action after the preview')
      .option('--json', 'Output as JSON')
      .action((options: ResourceActionOptions) => run([{ action }], options));
  }
}
