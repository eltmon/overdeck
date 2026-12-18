import { exitCli } from '../exit.js';
import { Command } from 'commander';
import chalk, { type ChalkInstance } from 'chalk';
import { parseIssueId, resolveIssueId } from '../../lib/issue-id.js';
import { resolveProjectFromIssueSync } from '../../lib/projects.js';
import { getReleaseSet, type ReleaseSet } from '../../lib/release-set.js';
import { runRelease } from '../../lib/release/release-engine.js';
import { lazyAction } from '../lazy-action.js';

const deployments = () => import('./rollout-deployments.js');

export function registerRolloutCommands(program: Command): void {
  const rollout = program
    .command('rollout')
    .description('Post-merge release status and retry');

  rollout
    .command('status <issueId>')
    .description('Print the release set for an issue (overall + per-component status)')
    .action(rolloutStatusCommand);

  rollout
    .command('retry <issueId>')
    .description('Re-run the release engine for an issue and print the resulting status')
    .action(rolloutRetryCommand);

  // PAN-6518: deployed revisions (GitHub deployments, verification.release).
  rollout
    .command('deployments <projectKey>')
    .description('List the recorded deployments of a project, newest first, with their state')
    .option('--environment <name>', 'Only this environment')
    .option('--json', 'Print JSON')
    .action(lazyAction(deployments, 'rolloutDeploymentsCommand'));

  rollout
    .command('show <projectKey> <deploymentId>')
    .description('Show one deployment: revision, statuses, changes, check runs and regression draft')
    .option('--json', 'Print JSON')
    .action(lazyAction(deployments, 'rolloutShowCommand'));

  rollout
    .command('issue <issueId>')
    .description("Show where an issue's merged change is: merged, deployed, verified, failed or unknown")
    .option('--json', 'Print JSON')
    .action(lazyAction(deployments, 'rolloutIssueCommand'));

  rollout
    .command('holds')
    .description('List the release holds that stop automatic merges')
    .option('--json', 'Print JSON')
    .action(lazyAction(deployments, 'rolloutHoldsCommand'));

  rollout
    .command('regression <projectKey> <deploymentId>')
    .description('Print the regression draft of a failed deployment')
    .action(lazyAction(deployments, 'rolloutRegressionCommand'));

  rollout
    .command('recheck <projectKey> <deploymentId>')
    .description('Run the release checks of a deployment again; earlier check runs are kept')
    .action(lazyAction(deployments, 'rolloutRecheckCommand'));

  rollout
    .command('clear-hold <projectKey>')
    .description('Clear the release hold of a project so automatic merges resume')
    .requiredOption('--reason <text>', 'Why the hold can be cleared (1 to 500 characters)')
    .action(lazyAction(deployments, 'rolloutClearHoldCommand'));

  rollout
    .command('sync <projectKey>')
    .description('Read the newest deployments of each configured environment from GitHub and verify them')
    .action(lazyAction(deployments, 'rolloutSyncCommand'));
}

function statusColor(status: string): ChalkInstance {
  switch (status) {
    case 'passed':
      return chalk.green;
    case 'failed':
    case 'rolled_back':
      return chalk.red;
    case 'partial':
      return chalk.yellow;
    case 'releasing':
      return chalk.cyan;
    default:
      return chalk.gray;
  }
}

function formatReleaseSet(releaseSet: ReleaseSet): string {
  const lines: string[] = [];
  lines.push(`Release status: ${statusColor(releaseSet.status)(releaseSet.status)}`);
  lines.push(`Project: ${releaseSet.projectKey} (${releaseSet.workspaceType})`);
  lines.push('');
  lines.push('Components:');
  const keyWidth = Math.max(...releaseSet.components.map(c => c.componentKey.length));
  for (const component of releaseSet.components) {
    const note = component.notes ? ` — ${component.notes}` : '';
    lines.push(
      `  ${component.componentKey.padEnd(keyWidth)}  order=${component.releaseOrder}  ${statusColor(component.status)(component.status)}${note}`,
    );
  }
  return lines.join('\n');
}

export async function rolloutStatusCommand(issueId: string): Promise<void> {
  if (!parseIssueId(issueId)) {
    console.error(chalk.red(`Invalid issue ID: ${issueId}`));
    return exitCli(1);
  }
  const canonicalIssueId = resolveIssueId(issueId);

  const resolved = resolveProjectFromIssueSync(canonicalIssueId);
  if (!resolved) {
    console.error(chalk.red(`No project configured for ${canonicalIssueId}`));
    return exitCli(1);
  }

  const releaseSet = getReleaseSet(canonicalIssueId);
  if (!releaseSet) {
    console.log(`No release set found for ${canonicalIssueId}.`);
    return;
  }

  console.log(formatReleaseSet(releaseSet));
}

export async function rolloutRetryCommand(issueId: string): Promise<void> {
  if (!parseIssueId(issueId)) {
    console.error(chalk.red(`Invalid issue ID: ${issueId}`));
    return exitCli(1);
  }
  const canonicalIssueId = resolveIssueId(issueId);

  const resolved = resolveProjectFromIssueSync(canonicalIssueId);
  if (!resolved) {
    console.error(chalk.red(`No project configured for ${canonicalIssueId}`));
    return exitCli(1);
  }

  const releaseSet = await runRelease(canonicalIssueId, resolved.projectPath);
  if (!releaseSet) {
    console.log(`${canonicalIssueId}: no release config — skipped.`);
    return;
  }

  console.log(formatReleaseSet(releaseSet));
}
