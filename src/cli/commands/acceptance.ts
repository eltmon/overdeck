/**
 * `pan acceptance` (PAN-6513): registration of run, list and replay for the
 * independent acceptance checks. The handlers live in acceptance-actions.ts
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
}
