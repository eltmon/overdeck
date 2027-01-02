/**
 * `pan plan` and its verbs (moved out of the CLI entry by PAN-8466, which adds `next-part`).
 * Light: each implementation loads only when its verb runs.
 */
import type { Command } from 'commander';

import { lazyAction } from '../lazy-action.js';

export function registerPlanCommand(program: Command): void {
  const planCmd = program
    .command('plan')
    .description('Planning lifecycle commands')
    .argument('[id]', 'Issue ID to plan')
    .option('--auto', 'Run non-interactive planning; inferred choices are recorded in plan.autoDecisions[]')
    .option('--auto-start', '[deprecated: use pan start <id>] After planning completes, automatically start the work agent — used by autonomous orchestrators')
    .option('--probe', 'Add an adversarial pre-finalize probe pass to the planning prompt')
    .option('--model <model>', 'Model to use for the planning role')
    .option('--harness <harness>', 'Coding-agent harness: claude-code | pi | ohmypi | codex | acp | kimi-code | opencode | muse | prime-agent | grok | antigravity (defaults to role/provider settings)')
    .option('--effort <level>', 'Planning effort: low | medium | high | xhigh | max')
    .option('--remote', 'Use remote planning workspace (Fly.io)')
    .option('--local', 'Use local planning workspace')
    .action(lazyAction(() => import('./plan.js'), 'planCommand'));

  planCmd
    .command('finalize')
    .description('Mark the workspace plan as proposed and promote it to canonical state')
    .option('-w, --workspace <path>', 'Workspace path (defaults to cwd, walks up to find .pan/)')
    .option('--issue <id>', 'Issue the plan belongs to, when the workspace folder is not named feature-<issue> (defaults to plan.id)')
    .option('--json', 'Emit JSON result')
    .option('--no-promote', 'Skip auto-promotion to main; leave spec at status=proposed for manual Done')
    .option('--no-quality-lint', 'Emergency bypass for xBRIEF quality lint during finalize')
    .option('--no-prd', 'Bypass the PRD-first gate for a genuinely trivial issue (loud; prefer writing the PRD)')
    .option('--critic', 'Require an independent different-family plan critique before promotion (automatic for architecture, substrate-improvement and security labels)')
    .action(lazyAction(() => import('./plan-finalize.js'), 'planFinalizeCommand'));

  planCmd
    .command('done <id>')
    .description('Complete planning — promote the xBRIEF and transition the issue to Planned')
    .option('--no-prd', 'Bypass the PRD-first gate for a genuinely trivial issue (loud; prefer writing the PRD)')
    .action(lazyAction(() => import('./plan-done.js'), 'planDoneCommand'));

  planCmd
    .command('next-part [id]')
    .description('Go on with a ticket after a merged part: ends the work session and plans the next part')
    .option('--json', 'Emit JSON result')
    .action(lazyAction(() => import('./plan-next-part.js'), 'planNextPartCommand'));
}
