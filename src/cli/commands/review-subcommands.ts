import type { Command } from 'commander';
import { lazyAction } from '../lazy-action.js';

export function registerReviewCommands(program: Command): void {
  const review = program
    .command('review')
    .description('Review-loop management: request re-review, abort reviewers, restart a round');

  review
    .command('request <id>')
    .description('Request review, or re-review after fixing feedback')
    .option('-m, --message <text>', 'Message describing the fixes applied')
    .option('--workspace <path>', 'Review an existing git worktree that pan start did not create (absolute path); later requests keep using it')
    .option('--branch <name>', 'Branch expected in --workspace (default: the one checked out there)')
    .action(lazyAction(() => import('./request-review.js'), 'requestReviewCommand'));

  review
    .command('waive-test-removal <id>')
    .description('Operator-only: let a net test removal past the test-skip gate at the current head')
    .requiredOption('--reason <text>', 'Why the removed tests are gone and nothing replaces them')
    .action(lazyAction(() => import('./review-waive-test-removal.js'), 'waiveTestRemovalCommand'));

  review
    .command('abort <id>')
    .description('Kill all running reviewer sessions and leave the worker idle')
    .action(lazyAction(() => import('./abort-review.js'), 'abortReviewCommand'));

  review
    .command('restart <id>')
    .description('Resume review and re-dispatch reviewers missing a report')
    .option('--model <model>', 'Override model for all reviewers (e.g. gpt-5.4, claude-sonnet-5)')
    .option('--role <role>', 'Restart only a specific reviewer role (correctness/security/performance/requirements)')
    .action(lazyAction(() => import('./review-restart.js'), 'reviewRestartCommand'));

  review
    .command('discussion <ref>')
    .description('Print the text of a GitHub issue or pull request (number, URL or issue id), only from accounts Overdeck trusts')
    .option('--repo <owner/name>', "Repository of a bare number (default: this checkout's origin)")
    .action(lazyAction(() => import('./review-discussion.js'), 'reviewDiscussionCommand'));

  // PAN-1048 R5: `pan review run` was removed. Review now runs as the role
  // primitive; this hidden command is only for convoy sub-role dispatch.
  review
    .command('spawn-reviewer <id>', { hidden: true })
    .description('Internal: spawn one review convoy sub-role')
    .requiredOption('--sub-role <role>', 'Reviewer sub-role (security/correctness/performance/requirements)')
    .requiredOption('--run-id <id>', 'Review run ID')
    .option('--workspace <path>', 'Workspace path')
    .option('--output <path>', 'Reviewer output path')
    .option('--context <path>', 'Context manifest path')
    .option('--model <model>', 'Override reviewer model')
    .action(lazyAction(() => import('./review-spawn-reviewer.js'), 'reviewSpawnReviewerCommand'));
}
