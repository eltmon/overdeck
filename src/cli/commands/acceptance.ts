/**
 * `pan acceptance` (PAN-6513): run, list and replay the independent
 * acceptance checks of an issue from the command line.
 *
 * `run` evaluates the scenario-referencing criteria at the workspace HEAD,
 * exactly as the verification worker does after a passed run; `list` prints
 * the stored receipts; `replay` re-runs one stored evaluation with its stored
 * synthetic fixtures. The heavy library modules load only when a subcommand
 * runs, so registering the group stays cheap.
 */

import { access } from 'node:fs/promises';
import type { Command } from 'commander';
import { lazyAction } from '../lazy-action.js';

export function registerAcceptanceCommands(program: Command): void {
  const acceptance = program
    .command('acceptance')
    .description('Independent acceptance checks: run them, list their receipts, replay one');

  acceptance
    .command('run <id>')
    .description("Run the independent acceptance checks for an issue's current head")
    .action(lazyAction(() => import('./acceptance.js'), 'acceptanceRunCommand'));

  acceptance
    .command('list <id>')
    .description("List an issue's acceptance receipts, newest first")
    .option('--json', 'Print the receipts as JSON')
    .action(lazyAction(() => import('./acceptance.js'), 'acceptanceListCommand'));

  acceptance
    .command('replay <id> <evaluationId>')
    .description('Replay a stored evaluation with its synthetic fixtures')
    .action(lazyAction(() => import('./acceptance.js'), 'acceptanceReplayCommand'));
}

function fail(message: string): void {
  console.error(message);
  process.exitCode = 1;
}

async function resolveProjectKey(issueId: string): Promise<string | null> {
  const { resolveProjectFromIssueSync } = await import('../../lib/projects.js');
  return resolveProjectFromIssueSync(issueId)?.projectKey ?? null;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function acceptanceRunCommand(id: string): Promise<void> {
  const issueId = id.toUpperCase();
  const { workspacePathForIssue } = await import('../../lib/workspace/stack-idle-config.js');
  const workspacePath = workspacePathForIssue(issueId);
  if (!workspacePath || !(await exists(workspacePath))) {
    fail(`No workspace for ${issueId}`);
    return;
  }
  const { runAcceptanceEvaluations } = await import('../../lib/cloister/factory-verification.js');
  const summary = await runAcceptanceEvaluations({ issueId, workspacePath, isRemote: false, logPrefix: 'acceptance-cli' });
  switch (summary.status) {
    case 'disabled':
      fail('Acceptance checks are off for this project. Set verification.acceptance.enabled: true in projects.yaml.');
      return;
    case 'no-plan':
      console.log(`${issueId} has no plan, so there is nothing to evaluate.`);
      return;
    case 'no-scenarios':
      console.log(`No acceptance criterion of ${issueId} references a protected scenario, so there is nothing to evaluate.`);
      return;
    case 'remote-unsupported':
      fail(`Acceptance checks do not run in remote workspaces (${issueId}).`);
      return;
    case 'unsupported-layout':
      fail(`Acceptance checks support only a single-repo project whose plan home is that repo (${issueId}).`);
      return;
    case 'error':
      fail(`Acceptance checks failed: ${summary.message}`);
      return;
    case 'evaluated':
      for (const result of summary.results) {
        console.log(
          `${result.criterion.itemId}/${result.criterion.subItemId}  ${result.outcome}  ${result.reason ?? '-'}  ${result.evaluationId ?? '-'}`,
        );
      }
      return;
  }
}

export async function acceptanceListCommand(id: string, options: { json?: boolean } = {}): Promise<void> {
  const issueId = id.toUpperCase();
  const projectKey = await resolveProjectKey(issueId);
  if (!projectKey) {
    fail(`No project for ${issueId}`);
    return;
  }
  const { listReceipts } = await import('../../lib/cloister/factory-receipts.js');
  const receipts = await listReceipts(projectKey, issueId);
  if (options.json) {
    console.log(JSON.stringify(receipts, null, 2));
    return;
  }
  if (receipts.length === 0) {
    console.log(`No acceptance receipts for ${issueId}`);
    return;
  }
  for (const r of receipts) {
    console.log(
      [
        r.evaluationId,
        `${r.criterion.itemId}/${r.criterion.subItemId}`,
        r.outcome,
        r.reason ?? '-',
        r.commit.slice(0, 8),
        r.finishedAt,
        r.replayOf ? `replay of ${r.replayOf}` : '-',
      ].join('  '),
    );
  }
}

export async function acceptanceReplayCommand(id: string, evaluationId: string): Promise<void> {
  const issueId = id.toUpperCase();
  const projectKey = await resolveProjectKey(issueId);
  if (!projectKey) {
    fail(`No project for ${issueId}`);
    return;
  }
  const { getProjectSync } = await import('../../lib/projects.js');
  const { resolveAcceptanceConfig } = await import('../../lib/cloister/factory-verification.js');
  const { replayEvaluation } = await import('../../lib/cloister/factory-runner.js');
  const { timeoutMs } = resolveAcceptanceConfig(getProjectSync(projectKey));
  const result = await replayEvaluation({ projectKey, issueId, evaluationId, timeoutMs });
  if (result.status === 'refused') {
    fail(`Replay refused: ${result.reason} — ${result.detail}`);
    return;
  }
  const receipt = result.receipt;
  console.log(`Evaluation ${receipt.evaluationId} (replay of ${evaluationId})`);
  console.log(`Outcome: ${receipt.outcome}${receipt.reason ? ` (${receipt.reason})` : ''}`);
  console.log(`Evidence: ${receipt.evidence.uri}`);
}
