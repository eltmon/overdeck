/**
 * pan close <id> — Human-gated close-out ceremony for completed issues.
 *
 * Verifies merge, archives artifacts, cleans up workspace/agent state,
 * closes the issue on the tracker, and applies the `closed-out` label.
 */

import { exitCli } from '../exit.js';
import chalk from 'chalk';
import type { Command } from 'commander';
import { Effect } from 'effect';
import { userInfo } from 'os';
import { closeOut, type WorkflowResult } from '../../lib/lifecycle/index.js';
import { resolveProjectFromIssueSync, extractTeamPrefix, findProjectByTeam } from '../../lib/projects.js';
import { resolveBareNumericId } from '../../lib/issue-id.js';
import { mapGitHubStateToCanonical, type CanonicalState } from '../../core/state-mapping.js';
import { acceptFlagFor, canAcceptDodMisses, DOD_ROWS, type DodRowId } from '../../lib/lifecycle/dod.js';
import { isTrackerIssueClosed } from '../../lib/cloister/issue-closed.js';
import type { CloseOutFacts } from '../../lib/lifecycle/close-out-facts.js';
import { resolveGitHubIssue } from '../../lib/tracker-utils.js';
import { sendCloseOutMembershipRefresh } from '../../lib/cloister/close-out-refresh.js';
import { trackerOwnsStatus } from '../../lib/tracker/status-owner.js';
import { runGh } from '../../lib/github-quota/run-gh.js';
import { withGitHubEvent } from '../../lib/github-quota/event.js';

async function notifyCloseOutMembershipRefresh(issueId: string): Promise<void> {
  const outcome = await sendCloseOutMembershipRefresh(issueId);

  if (outcome === 'failed') {
    console.warn(chalk.yellow(
      `Close-out completed for ${issueId}, but the live dashboard did not acknowledge its membership refresh signal; boot or periodic convergence will repair the snapshot.`,
    ));
  }
}

interface CloseOutOptions {
  force?: boolean;
  json?: boolean;
  abandon?: string;
  residue?: string;
  [key: string]: boolean | string | undefined;
}

function optionNameForRow(id: DodRowId): string {
  return `accept${id.split('-').map(part => part[0]!.toUpperCase() + part.slice(1)).join('')}`;
}

export function checkResidueFlagEligibility(args: {
  residueReason: string | null;
  abandonRequested: boolean;
  dodAcceptedRows: DodRowId[];
  agentId: string | undefined;
}): string | null {
  if (!args.residueReason) return null;

  if (args.residueReason.trim().length === 0) {
    return '--residue requires a non-empty reason';
  }
  if (args.abandonRequested) {
    return '--residue cannot be combined with --abandon flags';
  }
  if (args.dodAcceptedRows.length > 0) {
    return '--residue cannot be combined with --accept-* flags';
  }
  if (!args.agentId?.startsWith('conv-')) {
    return '--residue is operator-conversation-only (conv-*)';
  }

  return null;
}

function renderDodGate(result: WorkflowResult): void {
  if (!result.dodGate) return;
  console.log('Definition-of-Done gate: each row below is a step an issue must complete before close-out; MISS means the step has not verifiably happened.');
  console.log('ROW  ID            EXPECTED                                      OBSERVED                                      RESULT');
  for (const row of result.dodGate.rows) {
    const outcome = row.acceptedBy ? `MISS-ACCEPTED (${row.acceptedBy.by})` : row.status.toUpperCase();
    console.log(
      `${String(row.num).padEnd(4)} ${row.id.padEnd(13)} ${row.expected.padEnd(45)} ${row.observed.padEnd(45)} ${outcome}`,
    );
  }
  for (const row of result.dodGate.rows.filter(candidate => candidate.status === 'miss' && !candidate.acceptedBy)) {
    console.log(chalk.yellow(`Row ${row.num} (${row.id}) blocks close-out; ${`--accept-${row.id}`} records an explicit override.`));
  }
  console.log();
}

export function registerCloseCommand(program: Command): void {
  const command = program
    .command('close <id>')
    .description('Verify, clean up, and close issue on tracker')
    .option('--force', 'Skip confirmation prompt')
    .option('--json', 'Output as JSON');
  for (const row of DOD_ROWS.filter(candidate => candidate.overridable)) {
    command.option(
      acceptFlagFor(row),
      `Accept a missed DoD row ${row.num} (${row.title}) — recorded as an explicit override in the close-out record`,
    );
  }
  command.option(
    '--abandon <reason>',
    'Record an abandoned disposition (PAN-3211): skip the DoD gate and close without landing evidence. Operator-conversation only; cannot be combined with --accept-* flags',
  );
  command.option(
    '--residue <reason>',
    'Record a residue disposition (PAN-3396): close stale convention PRs/MRs, skip the DoD gate with verified evidence, and mark terminal without merge claim. Operator-conversation only; cannot be combined with --abandon or --accept-* flags',
  );
  command.action((id, options) => closeOutCommand(id, options));
}

async function readGitHubCanonicalState(owner: string, repo: string, number: number): Promise<CanonicalState> {
  const { stdout } = await runGh([
    'issue',
    'view',
    String(number),
    '--repo',
    `${owner}/${repo}`,
    '--json',
    'state,labels',
  ], { caller: 'cli', timeout: 10000 });
  const parsed = JSON.parse(stdout) as { state?: string; labels?: Array<string | { name?: string }> };
  const labels = (parsed.labels ?? [])
    .map(label => typeof label === 'string' ? label : label.name)
    .filter((label): label is string => typeof label === 'string');
  return mapGitHubStateToCanonical(parsed.state ?? 'open', labels);
}

export interface GitHubCloseState {
  state: 'open' | 'closed';
  reason: 'completed' | 'not_planned' | null;
}

/**
 * Read the raw close state of a GitHub issue, including its close reason.
 *
 * This is the same `gh issue view` door used by closeOutCommand; it is exported
 * so other CLI commands (e.g. `pan task sweep`) can look up tracker state
 * without reaching past the tracker door.
 */
export async function readGitHubCloseState(owner: string, repo: string, number: number): Promise<GitHubCloseState> {
  const { stdout } = await runGh([
    'issue',
    'view',
    String(number),
    '--repo',
    `${owner}/${repo}`,
    '--json',
    'state,stateReason',
  ], { caller: 'cli', timeout: 10000 });
  const parsed = JSON.parse(stdout) as { state?: string; stateReason?: string | null };
  const stateLower = (parsed.state ?? 'open').toLowerCase();
  const reasonLower = parsed.stateReason?.toLowerCase();
  return {
    state: stateLower === 'closed' ? 'closed' : 'open',
    reason: reasonLower === 'not_planned' ? 'not_planned' : reasonLower === 'completed' ? 'completed' : null,
  };
}

export async function closeOutCommand(id: string, options: CloseOutOptions): Promise<void> {
  const issueId = resolveBareNumericId(id);
  if (!issueId) {
    console.error(chalk.red(`Could not resolve issue ID "${id}"`));
    console.error(chalk.dim(
      'Pass a fully-qualified ID like "PAN-1148", or ensure the agent state dir exists at ~/.overdeck/agents/agent-<prefix>-<num>/',
    ));
    return exitCli(1);
  }

  // Close-out caller guard. Close-out is destructive (closes the tracker issue +
  // tears down the workspace/branches), so it is gated to:
  //   - `conv-*` — operator-driven conversations (the human is in the loop and
  //     explicitly asked). PAN-1621.
  //   - `flywheel-*` — the autonomous lifecycle orchestrator, now trusted to run
  //     close-out as the final step of the pipeline it manages. The close-out's
  //     own verify-merged step + the verifying-on-main state are the safety net
  //     against closing unfinished work.
  // All other autonomous pipeline agents (`agent-*`, `planning-*`, `strike-*`,
  // `inspect-*`, …) remain barred.
  const agentId = process.env.OVERDECK_AGENT_ID;
  const isOperatorConversation = agentId?.startsWith('conv-') ?? false;
  const isFlywheelOrchestrator = agentId?.startsWith('flywheel-') ?? false;
  if (agentId && !isOperatorConversation && !isFlywheelOrchestrator) {
    console.error(chalk.red('Close-out is not permitted for this agent. Only operator conversations (conv-*) and the flywheel orchestrator may close out issues.'));
    return exitCli(1);
  }

  const dodAcceptedRows = DOD_ROWS
    .filter(row => row.overridable && options[optionNameForRow(row.id)])
    .map(row => row.id);
  if (dodAcceptedRows.length > 0 && !canAcceptDodMisses(agentId ?? '')) {
    console.error(chalk.red('The flywheel orchestrator cannot accept missed Definition-of-Done rows. An operator must run pan close with the required --accept-<row> flags.'));
    return exitCli(1);
  }

  // PAN-3211: --abandon records an honest closed-without-landing disposition.
  // It is a bigger judgment than --accept (it says "this work never landed"),
  // so it is operator-conversation-only, mutually exclusive with --accept-*,
  // and (for GitHub issues) requires the tracker to confirm the issue is
  // already closed — abandoning live work through this path is refused.
  const abandonReason = typeof options.abandon === 'string' && options.abandon.trim().length > 0
    ? options.abandon.trim()
    : null;
  if (options.abandon !== undefined && !abandonReason) {
    console.error(chalk.red('--abandon requires a non-empty reason recorded in the durable record.'));
    return exitCli(1);
  }
  if (abandonReason) {
    if (dodAcceptedRows.length > 0) {
      console.error(chalk.red('--abandon cannot be combined with --accept-* flags: a close either proves landing (accept overrides) or declares no landing (abandon).'));
      return exitCli(1);
    }
    if (!isOperatorConversation) {
      console.error(chalk.red('--abandon is operator-conversation-only (conv-*). Pipeline agents and the flywheel may not declare an issue abandoned.'));
      return exitCli(1);
    }
  }

  // PAN-3396: --residue records an honest residue disposition for tracker-closed
  // pre-record-era issues with stale convention PRs/MRs. Similar to --abandon,
  // it is operator-conversation-only, mutually exclusive with --abandon and --accept-*,
  // and requires the tracker to confirm the issue is already closed.
  const residueReason = typeof options.residue === 'string' && options.residue.trim().length > 0
    ? options.residue.trim()
    : null;
  if (options.residue !== undefined && !residueReason) {
    console.error(chalk.red('--residue requires a non-empty reason recorded in the durable record.'));
    return exitCli(1);
  }
  if (residueReason) {
    if (dodAcceptedRows.length > 0) {
      console.error(chalk.red('--residue cannot be combined with --accept-* flags: a close either proves landing (accept overrides) or records a residue disposition.'));
      return exitCli(1);
    }
    if (abandonReason) {
      console.error(chalk.red('--residue cannot be combined with --abandon flags: choose one disposition path.'));
      return exitCli(1);
    }
    if (!isOperatorConversation) {
      console.error(chalk.red('--residue is operator-conversation-only (conv-*). Pipeline agents and the flywheel may not record a residue disposition.'));
      return exitCli(1);
    }
  }

  const issueLower = issueId.toLowerCase();
  const issueUpper = issueId.toUpperCase();

  // Resolve project
  const teamPrefix = extractTeamPrefix(issueId);
  const projectConfig = teamPrefix ? findProjectByTeam(teamPrefix) : null;
  let projectPath = '';

  if (projectConfig) {
    projectPath = projectConfig.path;
  } else {
    const resolved = resolveProjectFromIssueSync(issueId);
    if (resolved) {
      projectPath = resolved.projectPath;
    }
  }

  if (!projectPath) {
    console.error(chalk.red(`Could not resolve project for ${issueId}`));
    return exitCli(1);
  }

  // Determine tracker type. Same resolver as `pan start` and the dashboard
  // close-out, so custom-prefix GitHub projects resolve too (PAN-2628).
  const gh = resolveGitHubIssue(issueId);
  const isGitHub = gh.isGitHub;
  const owner = gh.isGitHub ? gh.owner : undefined;
  const repo = gh.isGitHub ? gh.repo : undefined;
  const number = gh.isGitHub ? gh.number : undefined;

  let canonicalState: CanonicalState | null = null;
  let canonicalStateError: string | null = null;
  if (isGitHub && owner && repo && number) {
    try {
      canonicalState = await readGitHubCanonicalState(owner, repo, number);
    } catch (error) {
      canonicalStateError = error instanceof Error ? error.message : String(error);    }
  }

  // PAN-3211: abandon requires positive tracker-closed evidence. For GitHub
  // issues the canonical read above must report a terminal state; for
  // non-GitHub issues there is no read here, so refuse rather than guess.
  if (abandonReason) {
    if (!isGitHub) {
      console.error(chalk.red('--abandon currently verifies tracker-closed via GitHub only; use the standard close-out path (with operator judgment) for tracker issues from other forges.'));
      return exitCli(1);
    }
    if (canonicalState !== 'done' && canonicalState !== 'canceled') {
      console.error(chalk.red(`--abandon requires the tracker issue to already be closed; canonical state is '${canonicalState ?? `unavailable${canonicalStateError ? `: ${canonicalStateError}` : ''}`}'. Abandoning live work is refused.`));
      return exitCli(1);
    }
  }

  const ctx = {
    issueId,
    projectPath,
    ...(isGitHub && owner && repo && number
      ? { github: { owner, repo, number } }
      : {}),
  };

  // PAN-7259: what the automatic close-out would wait for. stderr, so --json stays readable.
  // An abandoned or residue issue is closed without landed work on purpose.
  let facts: CloseOutFacts | undefined;
  if (!abandonReason && !residueReason) {
    const { closeOutWarnings, holdsInOneQuestion } = await import('../../lib/lifecycle/close-out-warnings.js');
    const issueClosed = canonicalState === 'done' || canonicalState === 'canceled';
    // PAN-7522: the close-out takes the same answer, unless the person takes longer than 30 seconds to confirm.
    const read = issueClosed ? { deps: {} } : await withGitHubEvent('close-out', issueUpper, () => holdsInOneQuestion(ctx));
    facts = 'facts' in read ? read.facts : undefined;
    for (const warning of await closeOutWarnings(ctx, issueClosed, read.deps)) console.error(chalk.yellow(`Warning: ${warning}`));
  }

  // Confirmation
  if (!options.force) {
    console.log(chalk.yellow(`\nClose-out ceremony for ${issueUpper}\n`));
    console.log(chalk.gray(`Issue should normally be in 'verifying-on-main' before close-out.`));
    if (canonicalState && canonicalState !== 'verifying_on_main') {
      console.log(chalk.yellow(`Warning: current canonical state is '${canonicalState}', not 'verifying_on_main'.`));
    } else if (canonicalStateError) {
      console.log(chalk.yellow(`Warning: could not read current canonical state: ${canonicalStateError}`));
    }
    console.log();
    console.log(chalk.gray('This will:'));
    console.log(chalk.gray('  1. Run the Definition-of-Done gate before any cleanup'));
    console.log(chalk.gray('  2. Verify PRD is preserved and archive workspace artifacts'));
    console.log(chalk.gray('  3. Clean up workspace and agent state'));
    console.log(chalk.gray(trackerOwnsStatus(issueUpper)
      ? '  4. Leave the ticket open (the tracker owns its status) and clear review status'
      : '  4. Close the tracker issue and clear review status'));
    console.log();

    // PAN-2628: with no TTY, readline never answers and Node exits 13 on the
    // unsettled top-level await. Refuse clearly instead.
    if (!process.stdin.isTTY) {
      console.error(chalk.red('Close-out needs confirmation: run it in an interactive terminal or pass --force.'));
      return exitCli(1);
    }

    const readline = await import('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const confirmed = await new Promise<boolean>((resolve) => {
      rl.question(chalk.yellow(`Proceed with close-out? [y/N] `), (answer) => {
        rl.close();
        resolve(answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes');
      });
    });

    if (!confirmed) {
      console.log(chalk.gray('Aborted.'));
      return;
    }
  }

  console.log(chalk.blue(`\nRunning close-out for ${issueUpper}...\n`));

  // PAN-3396: --residue requires tracker-closed verification
  if (residueReason) {
    const isClosed = await isTrackerIssueClosed(issueId);
    if (!isClosed) {
      console.error(chalk.red(`Cannot record residue disposition: ${issueUpper} is still open on the tracker.`));
      console.error(chalk.red('The tracker issue must be closed before recording a residue disposition.'));
      return exitCli(1);
    }
  }

  const result = await withGitHubEvent('close-out', issueUpper, () => Effect.runPromise(closeOut(ctx, {
    ...(facts ? { facts } : {}),
    dodAcceptedRows,
    dodAcceptedBy: process.env.OVERDECK_AGENT_ID || userInfo().username,
    ...(abandonReason
      ? { abandonDisposition: { reason: abandonReason, by: process.env.OVERDECK_AGENT_ID || userInfo().username } }
      : {}),
    ...(residueReason
      ? { residueDisposition: { reason: residueReason, by: process.env.OVERDECK_AGENT_ID || userInfo().username } }
      : {}),
  })));

  if (result.success) {
    await notifyCloseOutMembershipRefresh(issueUpper);
  }

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  renderDodGate(result);

  // Display step results
  for (const step of result.steps) {
    const icon = step.success ? (step.skipped ? chalk.yellow('⊘') : chalk.green('✓'))
      : chalk.red('✗');
    const msg = step.error
      ? chalk.gray(` — ${step.error}`)
      : step.details?.length
        ? chalk.gray(` — ${step.details.join('; ')}`)
        : '';
    console.log(`  ${icon} ${step.step}${msg}`);
  }

  console.log();

  if (result.success) {
    console.log(chalk.green(`Close-out complete for ${issueUpper}.`));
    // Exit explicitly: close-out opens the SQLite handle (and other resources)
    // whose open handles otherwise keep the event loop alive, so the command
    // hangs after printing "complete". The failure path below already exits;
    // this makes success symmetric. (PAN-1621)
    return exitCli(0);
  } else {
    const failedStep = result.steps.find(s => !s.success && !s.skipped);
    console.log(chalk.red(`Close-out failed: ${failedStep?.error || 'Unknown error'}`));
    return exitCli(1);
  }
}
