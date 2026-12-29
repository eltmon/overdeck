/**
 * `pan acceptance` (PAN-6513): registration of run, list and replay for the
 * independent acceptance checks, and of follow-up (PAN-7865). The handlers live in acceptance-actions.ts
 * and load only when a subcommand runs, so registering the group stays cheap.
 */

import type { Command } from 'commander';
import { lazyAction } from '../lazy-action.js';

export function registerAcceptanceCommands(program: Command): void {
  const acceptance = program
    .command('acceptance')
    .description('Independent acceptance checks: run them, list their receipts, replay one');

  acceptance
    .command('run <id>')
    .description("Run the independent acceptance checks for an issue's current head")
    .action(lazyAction(() => import('./acceptance-actions.js'), 'acceptanceRunCommand'));

  acceptance
    .command('list <id>')
    .description("List an issue's acceptance receipts, newest first")
    .option('--json', 'Print the receipts as JSON')
    .action(lazyAction(() => import('./acceptance-actions.js'), 'acceptanceListCommand'));

  acceptance
    .command('replay <id> <evaluationId>')
    .description('Replay a stored evaluation with its synthetic fixtures')
    .action(lazyAction(() => import('./acceptance-actions.js'), 'acceptanceReplayCommand'));

  acceptance
    .command('follow-up <id> <evaluationId>')
    .description('Show who owns a failed result and the message that sends it back')
    .option('--to <agent-id>', 'Write to this agent instead of the owner')
    .option('--send', 'Send the message to the agent named with --to')
    .option('--after <n>', 'Newest follow-up number you saw for this check (default: 0, none)')
    .action(lazyAction(() => import('./acceptance-actions.js'), 'acceptanceFollowUpCommand'));
}
