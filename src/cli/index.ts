#!/usr/bin/env node
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { ensureCompatibleNode } from './node-preflight.js';
import { maybePrintVersionAndExit, preparseYoloFlag, runEarlyCliSteps } from './cli-preflight.js';
import { ignoreClosedReaders } from './stdio.js';

// PAN-6907: `pan … | head` ends quietly; the command still runs to its end.
ignoreClosedReaders();
// Relaunch under a compatible Node (>=22) before anything else runs. If the
// current runtime is already Node 22+ this is a no-op; otherwise it re-execs the
// CLI under an installed Node 22+, or exits with a specific fix command.
await ensureCompatibleNode();
// PAN-6443: `pan --version` answers before the program is built.
maybePrintVersionAndExit(join(import.meta.dirname, '../../package.json'));

// Load ~/.overdeck.env before any other imports
// This makes API keys and other env vars available to all commands
const OVERDECK_ENV_FILE = join(homedir(), '.overdeck.env');
if (existsSync(OVERDECK_ENV_FILE)) {
  try {
    const envContent = readFileSync(OVERDECK_ENV_FILE, 'utf-8');
    for (const line of envContent.split('\n')) {
      const trimmed = line.trim();
      // Skip comments and empty lines
      if (!trimmed || trimmed.startsWith('#')) continue;

      const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (match) {
        const [, key, value] = match;
        // Only set if not already defined in process.env
        if (process.env[key] === undefined) {
          process.env[key] = value.trim();
        }
      }
    }
  } catch (error) {
    // Non-fatal: warn but continue. An isolated agent's sandbox denies the file on purpose (PAN-7023).
    if (process.env.OVERDECK_ISOLATED !== '1') console.warn('Warning: Failed to load ~/.overdeck.env:', (error as Error).message);
  }
}

import { Command, Option } from 'commander';
import chalk from 'chalk';
import { lazyAction } from './lazy-action.js';
import type { RoleEffort } from '../lib/config-yaml.js';
import type { RuntimeName } from '../lib/runtimes/types.js';
import { defineUpCommand, registerReloadAndRestartCommands } from './commands/dashboard-lifecycle-commands.js';
import { registerTellCommand } from './commands/tell-register.js';
import { CommandGroupLoader, resolveGroupDemand } from './command-group-loader.js';
import { COMMAND_GROUPS } from './command-groups.js';
import { COMMAND_GROUP_HELP_STUBS } from './command-group-help-stubs.generated.js';
import { exitCli } from './exit.js';
import { runCli } from './cli-run.js';
import { throwOnCommanderExit } from './commander-exit.js';
import { setDefaultNetworkLane } from '../lib/network/network-call.js';

// PAN-7396: a person waits for every command.
setDefaultNetworkLane('foreground');
preparseYoloFlag();

// Default action: no args → serve (npx overdeck). Decided before group
// registration so the loader sees the command that will actually run.
if (process.argv.length === 2) {
  process.argv.push('serve');
}
await runEarlyCliSteps();

const program = new Command();
program.enablePositionalOptions();
// Command groups register only when argv needs them (PAN-4195): see command-groups.ts.
const groups = new CommandGroupLoader(program, resolveGroupDemand(process.argv), COMMAND_GROUPS, COMMAND_GROUP_HELP_STUBS);

const ensureDashboardBundle = async (
  bundledServer: string,
  bundledFrontendIndex: string,
  sourceDashboard: string,
) => {
  if (existsSync(bundledServer) && existsSync(bundledFrontendIndex)) {
    return true;
  }

  if (!existsSync(sourceDashboard)) {
    return false;
  }

  console.log(chalk.yellow('⚠ Dashboard bundle is incomplete; rebuilding dashboard assets...'));

  try {
    const { execSync } = await import('child_process');
    execSync('npm run build:dashboard', {
      cwd: join(import.meta.dirname, '..', '..'),
      stdio: ['pipe', 'inherit', 'pipe'],
    });
  } catch (err: unknown) {
    const e = err as { stderr?: Buffer };
    if (e.stderr) process.stderr.write(e.stderr);
    return false;
  }

  return existsSync(bundledServer) && existsSync(bundledFrontendIndex);
};

program
  .name('overdeck')
  .description('Multi-agent orchestration for AI coding assistants')
  .version(JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf-8')).version)
  .option(
    '--yolo [value]',
    'Override permission mode for spawned Claude Code agents. ' +
    'Default is auto (--permission-mode default; Overdeck\'s auto-approve hook approves every tool call in sessions Overdeck launches). ' +
    '--yolo or --yolo=true switches to bypass (--permission-mode bypassPermissions); ' +
    '--yolo=false (--no-yolo) forces auto mode. ' +
    'Equivalent to setting PAN_YOLO=true|false. Works in any argv position. ' +
    'Falls back to config.claude.permissionMode.'
  );
// Note: --yolo is intercepted by the pre-parse block above before commander runs,
// so the option declaration is for `--help` rendering only — it never receives a value.

program
  .command('init')
  .description('Initialize Overdeck (~/.overdeck/)')
  .action(lazyAction(() => import('./commands/init.js'), 'initCommand'));

program
  .command('sync')
  .description('Sync skills and render managed launch context')
  .option('--dry-run', 'Show what would be synced')
  .option('--force', 'Overwrite files modified since Overdeck installed them')
  .option('--diff', 'Show diff for modified files')
  .option('--backup-only', 'Only create backup')
  .option('--if-changed', 'Skip the sync when inputs are unchanged (used by startup)')
  .action(lazyAction(() => import('./commands/sync.js'), 'syncCommand'));

// pan context — layered context distribution (PAN-1201)
const context = program
  .command('context')
  .description('Manage the layered context model (global / project / workspace)');

context
  .command('list')
  .description("Show all three layers' files")
  .option('--layer <layer>', 'Limit to one layer: global, project, or workspace')
  .option('--json', 'Output as JSON')
  .action(lazyAction(() => import('./commands/context-layers.js'), 'contextListCommand'));

context
  .command('edit')
  .description('Open a context layer in $EDITOR')
  .option('--layer <layer>', 'Layer to edit: global (default), project, or workspace')
  .action(lazyAction(() => import('./commands/context-layers.js'), 'contextEditCommand'));

context
  .command('sync')
  .description('Refresh Overdeck-managed session context artifacts')
  .action(lazyAction(() => import('./commands/context-layers.js'), 'contextSyncCommand'));

context
  .command('diff')
  .description('Show what each harness would receive after templating')
  .option('--harness <harness>', 'Limit to one harness: claude or pi')
  .action(lazyAction(() => import('./commands/context-layers.js'), 'contextDiffCommand'));

context
  .command('validate')
  .description('Lint layer templates for unclosed or unknown harness blocks')
  .action(lazyAction(() => import('./commands/context-layers.js'), 'contextValidateCommand'));

context
  .command('migrate')
  .description('One-shot migration from the deprecated sync.devroot model')
  .option('--yes', 'Register every discovered project without prompting')
  .action(lazyAction(() => import('./commands/context-layers.js'), 'contextMigrateCommand'));

context
  .command('detach')
  .description('Explicitly remove historical Overdeck managed regions from native instruction files')
  .option('--dry-run', 'Preview exact files and managed blocks without changing anything')
  .option('--apply', 'Back up each file and remove only an unambiguous managed block')
  .action(lazyAction(() => import('./commands/context-layers.js'), 'contextDetachCommand'));

context.action(lazyAction(() => import('./commands/context-layers.js'), 'contextLayersHelp'));

program
  .command('restore [timestamp]')
  .description('Restore from backup')
  .action(lazyAction(() => import('./commands/restore.js'), 'restoreCommand'));

// Backup management
const backup = program.command('backup').description('Manage backups');

backup
  .command('list')
  .description('List all backups')
  .option('--json', 'Output as JSON')
  .action(lazyAction(() => import('./commands/backup.js'), 'backupListCommand'));

backup
  .command('clean')
  .description('Remove old backups')
  .option('--keep <count>', 'Number of backups to keep', '10')
  .action(lazyAction(() => import('./commands/backup.js'), 'backupCleanCommand'));

await groups.register('skills');
await groups.register('pair');
await groups.register('tailscale');
await groups.register('token');
await groups.register('team');
await groups.register('mcp');
await groups.register('triggers');
await groups.register('integrations');
await groups.register('github');

// pan issues — list and triage work
program
  .command('issues')
  .description('List and triage work across configured trackers')
  .option('--all', 'Include closed issues')
  .option('--mine', 'Show only my assigned issues')
  .option('--json', 'Output as JSON')
  .option('--tracker <type>', 'Query specific tracker (linear/github/gitlab/rally/jira)')
  .option('--all-trackers', 'Query all configured trackers')
  .option('--triage', 'Show triage queue')
  .action(async (options) => {
    if (options.triage) {
      const { triageCommand } = await import('./commands/triage.js');
      triageCommand(undefined, options);
    } else {
      const { listCommand: issuesCommand } = await import('./commands/issues.js');
      issuesCommand(options);
    }
  });

// pan show <id> — unified observation
program
  .command('show <id>')
  .description('Unified lens: derived issue state, CV, context, health for one issue')
  .option('--cv', 'Agent work history only')
  .option('--context', 'Context engineering state only')
  .option('--health', 'Health + heartbeat only')
  .option('--json', 'Output as JSON')
  .action(lazyAction(() => import('./commands/show.js'), 'showCommand'));

// pan open <target> — open a file, folder or issue workspace in Overdeck (PAN-5349)
program
  .command('open <target>')
  .description('Open a file, folder or issue workspace in Overdeck')
  .option('-e, --editor [editor]', 'Open in an external editor instead (cursor, vscode, zed, file-manager, …)')
  .option('--line <n>', 'Open a file at this line')
  .option('--column <n>', 'Open a file at this column')
  .option('--new-tab', 'Open in a new browser tab instead of the focused dashboard tab')
  .option('--link', 'Print a portable link to the file or folder instead of opening it')
  .action(lazyAction(() => import('./commands/open.js'), 'openCommand'));

// pan review-branch <repo> <head> — PR-shaped review of a local branch (PAN-6703)
program
  .command('review-branch <repo> <head>')
  .description('Open a PR-shaped diff of a local branch in Overdeck, without a pull request')
  .option('--base <ref>', 'Compare against this ref (default: the stack parent, else the PR target branch)')
  .option('--mode <mode>', 'three-dot (default, what a pull request shows) or two-dot')
  .option('--no-open', 'Print the URL without opening a browser')
  .option('--json', 'Print the result as JSON')
  .action(lazyAction(() => import('./commands/review-branch.js'), 'reviewBranchCommand'));

// pan integrate file-manager — right-click "Open in Overdeck" (PAN-5349)
await groups.register('integrate');
// pan semgrep ci-setup — Semgrep GitHub Actions workflow (PAN-4592)
await groups.register('semgrep');
// pan computer — desktop computer use (PAN-5452)
await groups.register('computer');
// pan browser — Overdeck's server-owned browser (PAN-6037)
await groups.register('browser');

await groups.register('review');
await groups.register('acceptance');

// pan usage — plan usage for Claude and Codex accounts (PAN-6054)
program
  .command('usage')
  .description('Show plan usage (5-hour, weekly and model limits) for Claude and Codex accounts')
  .option('--json', 'Print the usage snapshot as JSON')
  .option('--refresh', 'Ask the dashboard to refresh before printing')
  .action(lazyAction(() => import('./commands/usage.js'), 'usageCommand'));

// pan notifications — pause or resume every notification on this machine (PAN-6264)
const notifications = program.command('notifications').description('Pause or resume push, browser and spoken notifications on this machine');
notifications.command('status').description('Show whether notifications are paused').option('--json', 'Print the status as JSON')
  .action(lazyAction(() => import('./commands/notifications.js'), 'notificationsStatusCommand'));
notifications.command('pause').description('Pause notifications (until resumed unless --for or --until is given)')
  .option('--for <duration>', 'Pause for a duration such as 30m, 1h or 2d')
  .option('--until <HH:MM>', 'Pause until the next HH:MM local time')
  .option('--json', 'Print the status as JSON')
  .action(lazyAction(() => import('./commands/notifications.js'), 'notificationsPauseCommand'));
notifications.command('resume').description('Resume notifications now').option('--json', 'Print the status as JSON')
  .action(lazyAction(() => import('./commands/notifications.js'), 'notificationsResumeCommand'));

program.command('staffing <id>').description('Show the work model and swarm policy in effect for an issue').action(lazyAction(() => import('./commands/staffing.js'), 'staffingCommand'));

// pan backlog — sequence writer surface
const backlog = program
  .command('backlog')
  .description('Backlog sequencer management');

backlog
  .command('write-sequence <file>')
  .description('Validate a SequenceDoc JSON file, write it to .pan/backlog/sequence.md, and commit it')
  .option('--project-root <path>', 'Project root (default: cwd)')
  .action(lazyAction(() => import('./commands/backlog-write-sequence.js'), 'backlogWriteSequenceCommand'));
backlog.command('next').description('Show what the Flywheel may start now, and what waits and why')
  .option('--slots <n>', 'Agent slots to fill (default: roles.flywheel.maxAgents minus work in flight)')
  .option('--project <key>', 'Registered project to read (default: the dashboard project)')
  .option('--book <id>', 'Order book to apply (default: the active book)')
  .option('--json', 'Print the selection as JSON')
  .action(lazyAction(() => import('./commands/backlog-next.js'), 'backlogNextCommand'));

// pan plan finalize <id>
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
  .action(lazyAction(() => import('./commands/plan.js'), 'planCommand'));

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
  .action(lazyAction(() => import('./commands/plan-finalize.js'), 'planFinalizeCommand'));

planCmd
  .command('done <id>')
  .description('Complete planning — promote the xBRIEF and transition the issue to Planned')
  .option('--no-prd', 'Bypass the PRD-first gate for a genuinely trivial issue (loud; prefer writing the PRD)')
  .action(lazyAction(() => import('./commands/plan-done.js'), 'planDoneCommand'));

registerTellCommand(program);
program
  .command('ask [id] [question]')
  .description('Ask the operator: --title asks without stopping, <issue> "<question>" asks and waits; also: list, resolve <id>')
  .option('--title <title>', 'Ask without stopping: the question as a short title; the answer arrives as a message')
  .option('--recommend <n>', 'With --title: the number of the choice you recommend')
  .option('--careful', 'With --title: about deleting, publishing or money; never part of Accept all')
  .option('--link <url>', 'With --title: a page that helps to decide')
  .option('--no-free-answer', 'With --title: only the given choices can be picked')
  .option('--option <label>', 'A choice the operator can pick (repeat 2-4 times); with --title: "<label> :: <what happens>"', (value: string, previous: string[] = []) => [...previous, value], [] as string[])
  .option('--context <text>', 'What you already tried or know, shown with the question')
  .option('--withdraw', 'Close your open decision request (answered another way, or no longer needed)')
  .action(lazyAction(() => import('./commands/ask.js'), 'askCommand'));
program
  .command('answer <id> [option]')
  .description('Show a pending pane choice, or answer its numbered option')
  .option('--confirm-wait <since>', 'Allow a permission prompt that waited over an hour; the refusal prints the value')
  .action(lazyAction(() => import('./commands/answer.js'), 'answerCommand'));
await groups.register('monitor');
program
  .command('kill <id>')
  .alias('stop')
  .description('Stop one qualified agent, or all agents when given an issue ID (workspace preserved)')
  .option('--force', 'Force kill without confirmation')
  .action(lazyAction(() => import('./commands/kill.js'), 'killCommand'));
await groups.register('resetSession');
program
  .command('pause <id>')
  .description('Persistently pause an agent and stop it if running')
  .option('--reason <reason>', 'Reason to store with the pause gate')
  .action(lazyAction(() => import('./commands/pause.js'), 'pauseCommand'));

program
  .command('unpause <id>')
  .description('Clear an agent pause gate without spawning it')
  .action(lazyAction(() => import('./commands/unpause.js'), 'unpauseCommand'));

program
  .command('untroubled <id>')
  .description('Clear an agent troubled gate without spawning it')
  .action(lazyAction(() => import('./commands/untroubled.js'), 'untroubledCommand'));

program
  .command('fork [conv]')
  .description('Summary Fork a conversation — creates new session from a summary of previous work; omit <conv> to fork the conversation you are in')
  .option('--model <model>', 'Model for the summary-forked session')
  .option('--effort <level>', 'Reasoning effort for the new conversation: low, medium, high, xhigh or max; defaults to the source conversation\'s effort')
  .option('--cwd <path>', 'Working directory for the summary-forked session')
  .option('--allow-primary', 'Operator only: allow --cwd to be a project\'s primary checkout (refused for agent sessions)')
  .option('--project <key>', 'Project (yaml key or display name) for the new conversation; defaults to inheriting the source conversation\'s project')
  .option('--plain', 'Skip summary generation and copy raw conversation history')
  .action(lazyAction(() => import('./commands/fork.js'), 'forkCommand'));

program
  .command('handoff [conv] [focus...]')
  .description('Conversation handoff that spawns a new conversation; omit <conv> (or pass "self") to hand off the conversation you are in; trailing text becomes the focus — MAX 10000 characters (keep it short; long briefs belong in a file the focus points at). Very large source conversations are auto-degraded (truncated smart summary → heuristic → focus-only) and still hand off without aborting.')
  .option('--model <model>', 'Model for the handoff-forked (new) conversation')
  .option('--effort <level>', 'Reasoning effort for the new conversation: low, medium, high, xhigh or max; defaults to the source conversation\'s effort')
  .option('--harness <harness>', 'Ignored: harness is provider-default-only (PAN-1984)')
  .option('--cwd <path>', 'Working directory for the new conversation')
  .option('--allow-primary', 'Operator only: allow --cwd to be a project\'s primary checkout (refused for agent sessions)')
  .option('--project <key>', 'Project (yaml key or display name) for the new conversation; defaults to inheriting the source conversation\'s project')
  .option('--issue <id>', 'Issue ID to associate with the new conversation; without --cwd the new conversation starts in the issue workspace when it exists')
  .option('--role <role>', 'Pane role for the new conversation: conversation (default), work, review, test, plan. With --issue, review makes the handoff the issue\'s Review row')
  .option('--title <title>', 'Title for the new conversation; defaults to "Handoff: <focus>" (first ~70 chars) or "Handoff: <source title>" without focus')
  .option('--author <author>', 'Who authors the handoff doc: external (default) or source', 'external')
  .option('--author-model <model>', 'Model for the external authoring session (only when --author=external); defaults to conversations.handoff_author_model, else the source conversation\'s model')
  .option('--author-harness <harness>', 'Ignored: author harness is provider-default-only (PAN-1984)')
  .option('--skill <name>', 'Turn this skill on for the new conversation only (repeatable); a pack skill is <pack>/<skill>', (value: string, previous: string[]) => [...previous, value], [] as string[])
  .option('--pack <id>', 'Turn on every non-opt-in skill of this cached skill pack for the new conversation only (repeatable)', (value: string, previous: string[]) => [...previous, value], [] as string[])
  .option('--group <name>', 'Turn on every cached pack of this pack group for the new conversation only (repeatable)', (value: string, previous: string[]) => [...previous, value], [] as string[])
  .option('--hold', 'Create and launch the new conversation without sending the kickoff; start it with Send in the dashboard or pan handoff start <conv>')
  .option('--fresh', 'Start a clean conversation: no handoff document, no summary, no parent link; the focus is its first message. Project, cwd, model and effort still default from the source')
  .action(lazyAction(() => import('./commands/handoff.js'), 'handoffCommand'));

program
  .command('unarchive-conversation <query>')
  .description('Restore an archived conversation by exact name or matching title')
  .action(lazyAction(() => import('./commands/unarchive-conversation.js'), 'unarchiveConversationCommand'));

program
  .command('resume <id>')
  .description('Resume from saved Claude session')
  .option('--host', 'Bypass workspace docker stack-health gate and resume on the host')
  .option('--yes', 'Confirm --host in non-interactive contexts')
  .option('--compact', 'Summarize the saved session out-of-band and respawn a fresh session seeded with the summary (recovers a context-wedged agent without the harness /compact deadlock)')
  .action(lazyAction(() => import('./commands/resume.js'), 'resumeCommand'));

program
  .command('recover [id]')
  .description('Recover crashed or stopped agent')
  .option('--all', 'Auto-recover all crashed agents')
  .option('--compact', 'Compact-respawn a context-wedged agent, including troubled/user-stopped work agents that automatic recovery will not resume')
  .option('--json', 'Output as JSON')
  .option('--model <model>', 'Override model on recovery (e.g. switch off Kimi when quota is exhausted)')
  .action(lazyAction(() => import('./commands/recover.js'), 'recoverCommand'));
program
  .command('sync-main <id>')
  .description('Merge latest main into workspace feature branch')
  .action(lazyAction(() => import('./commands/sync-main.js'), 'syncMainCommand'));

program
  .command('done <id>')
  .description('Mark work complete, move to review')
  .option('-c, --comment <message>', 'Comment for the tracker')
  .option('--force', 'Skip pre-flight completion checks')
  .option('--test-waived <reason>', 'Skip the test-requirement gate; reason must include rationale and SHA of an existing test that covers the requirement')
  .option('--strike', 'Strike shape: verify the strike branch is contained in origin/main; no PR is opened')
  .action(lazyAction(() => import('./commands/done.js'), 'doneCommand'));

program
  .command('reopen <id>')
  .description('Re-enter the pipeline for a closed/completed/cancelled issue (resets specialist state). For issues already in progress, use `pan review restart`.')
  .option('--reason <reason>', 'Reason for reopening')
  .option('--force', 'Skip the in-progress guard and confirmation prompt')
  .action(lazyAction(() => import('./commands/reopen.js'), 'reopenCommand'));

program
  .command('wipe <id>')
  .description('Destructive: removes workspace files, kills processes, deletes branches, clears review state, and resets tracker status')
  .option('--force', 'Skip confirmation')
  .option('-y, --yes', 'Skip confirmation')
  .action(lazyAction(() => import('./commands/wipe.js'), 'wipeCommand'));

program
  .command('destroy <id>')
  .description('Alias for workspace destroy: remove the issue workspace worktree and branch')
  .option('--force', 'Force removal even with uncommitted changes')
  .option('--project <path>', 'Explicit project path (overrides registry)')
  .option('--shape <shape>', 'Limit to one shape: base|strike|slot|all (default: all)')
  .action(lazyAction(() => import('./commands/workspace.js'), 'destroyCommand'));

await groups.register('close');

await groups.register('start');

program
  .command('strike <ids...>')
  .description('Spawn strike agent(s) — implement a fix on a strike branch and open a PR against main for the operator to merge. Bypasses plan/review/test/ship.')
  .option('--model <model>', 'Model override (defaults to roles.strike.model from config)')
  .option('--harness <harness>', 'Coding-agent harness: claude-code | pi | ohmypi | codex | acp | kimi-code | opencode | muse | prime-agent | grok | antigravity (defaults to role/provider settings)')
  .option('--effort <level>', 'Strike effort: low | medium | high | xhigh | max (default high)')
  .option('--dry-run', 'Print what would happen without spawning')
  .action(async (ids: string[], options: { model?: string; harness?: RuntimeName; effort?: RoleEffort; dryRun?: boolean }) => (await import('./commands/strike.js')).strikeCommand(ids, options));
await groups.register('knowledge'); await groups.register('wiki');
await groups.register('swarm'); await groups.register('task');
await groups.register('workspace');
await groups.register('vault');
await groups.register('account');
await groups.register('sharing');
await groups.register('test');
await groups.register('tts');

// Register release commands (pan release check/stable/canary/notes)
await groups.register('release');
await groups.register('rollout');

await groups.register('memory');
await groups.register('briefing');
await groups.register('compliance');
await groups.register('registry'); await groups.register('orders');
await groups.register('models');
await groups.register('parked');
await groups.register('docs');

// Register admin commands (pan admin cloister, pan admin specialists, etc.)
await groups.register('admin');

// Register conversations commands (pan conversations scan, search, list, show, cost, enrich)
await groups.register('conversations');

// Register ohmypi-auth commands (pan ohmypi-auth status|login; pan pi-auth is a deprecated alias)
await groups.register('ohmypiAuth');

// Register install command
await groups.register('install');

// Register caveman commands (pan caveman-compress)
await groups.register('caveman');
await groups.register('scope');
await groups.register('map');
await groups.register('spawn');
await groups.register('worker');
await groups.register('council');
await groups.register('pr'); await groups.register('ci');
await groups.register('lane');
await groups.register('flywheel');
await groups.register('merge');
await groups.register('artifacts'); await groups.register('bot');

// Shorthand: pan status = pan status
program
  .command('status')
  .description('Show running agents')
  .option('--json', 'Output as JSON')
  .option('--context', 'Show context window usage % for each agent')
  .action(lazyAction(() => import('./commands/status.js'), 'statusCommand'));

// Dashboard commands
program
  .command('dev')
  .description('Start dashboard in development mode with Vite HMR')
  .option('--skip-traefik', 'Skip Traefik startup')
  .option('--no-deacon', 'Skip Cloister/Deacon auto-start (escape hatch when deacon\'s startup scan is starving the event loop)')
  .option('--no-resume', 'Disable agent auto-resume (opt out of the default-on auto-resume)')
  .action(lazyAction(() => import('./commands/dev.js'), 'devCommand'));

defineUpCommand(program)
  .action(async (options) => { const restartModule = await import('./commands/restart.js'); if (restartModule.refuseNonPrimaryDashboardCwd(process.cwd(), 'start')) return;
    const { isNoResumeCliOptionEnabled } = await import('../lib/boot-no-resume.js');
    const { applyBootGateEnv, formatBootGateState, resolveBootGates } = await import('../lib/boot-gates.js');
    const { getManagedTmuxSocketName } = await import('../lib/tmux.js');
    const { Effect } = await import('effect');
    const noResume = isNoResumeCliOptionEnabled(options);
    const bootGates = resolveBootGates(options);
    const { spawn, execSync } = await import('child_process');
    const { join, dirname } = await import('path');
    const { fileURLToPath } = await import('url');
    const { readFileSync, existsSync } = await import('fs');
    const { parse } = await import('@iarna/toml');
    const { resolveDashboardReadyUrl } = await import('./up-readiness.js');

    // Find dashboard - check bundled first, then source
    const __dirname = dirname(fileURLToPath(import.meta.url));
    const bundledServer = join(__dirname, '..', 'dashboard', 'server.js');
    const bundledFrontendIndex = join(__dirname, '..', 'dashboard', 'public', 'index.html');
    const srcDashboard = join(__dirname, '..', '..', 'src', 'dashboard');

    // Check if Traefik is enabled
    const configFile = join(process.env.HOME || '', '.overdeck', 'config.toml');
    let traefikEnabled = false;
    let traefikDomain = 'overdeck.localhost';
    let dashboardPort = 3010;
    let dashboardApiPort = 3011;

    if (existsSync(configFile)) {
      try {
        const configContent = readFileSync(configFile, 'utf-8');
        const config = parse(configContent) as any;
        traefikEnabled = config.traefik?.enabled === true;
        traefikDomain = config.traefik?.domain || 'overdeck.localhost';
        dashboardPort = config.dashboard?.port || 3010;
        dashboardApiPort = config.dashboard?.api_port || 3011;
      } catch (error) {
        console.log(chalk.yellow('Warning: Could not read config.toml'));
      }
    }

    console.log(chalk.bold('Starting Overdeck...\n'));

    // PAN-1641: start the local Ollama server only when the config names an
    // ollama: model. Never fails `pan up`.
    await (await import('./commands/up-ollama.js')).ensureOllamaForUp(
      (await import('../lib/config-yaml.js')).loadConfigSync().config,
    );

    // Refuse to start a detached production dashboard on top of a running
    // interactive `pan dev` session — they would fight over the same ports.
    {
      const { readDevSupervisorMarker, devSupervisorRefusalLines } = await import('../lib/dev-supervisor.js');
      const dev = readDevSupervisorMarker();
      if (dev) {
        for (const line of devSupervisorRefusalLines('start a detached dashboard', dev)) {
          console.error(chalk.yellow(line));
        }
        process.exitCode = 2;
        return;
      }
    }

    if (noResume) {
      console.log(chalk.yellow('  [no-resume mode active] Agent auto-resume is disabled for this dashboard boot'));
    }
    console.log(chalk.dim(`  Boot gates: ${formatBootGateState(bootGates)}`));

    // Startup sync (skills, agents, hooks, MCP config, and Overdeck-owned
    // launch context artifacts) is DEFERRED to run in the
    // background AFTER the dashboard is listening — see startPostLaunchSidecars
    // below. Running it here cost ~22s on every `overdeck up`, blocking the
    // server from even spawning, and the dashboard does not depend on synced
    // content to boot. Deferring it shaves that ~22s off time-to-available.

    // Ensure host tools: tmux is required (fatal if it cannot be installed) only
    // under the tmux terminal backend; under Herdr a missing tmux warns. See
    // ensureHostTools in the prereq registry.
    {
      const { ensureHostTools } = await import('../lib/prereqs/registry.js');
      await ensureHostTools();
    }

    // Flush stale provider env vars from the tmux server's global environment.
    // The server inherits the parent's env at startup and persists it — stale
    // ANTHROPIC_BASE_URL etc. would leak into new sessions. Use set-environment
    // -gu to unset them without killing existing sessions.
    {
      const { execSync } = await import('child_process');
      const providerVars = [
        'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN',
        'OPENAI_API_KEY', 'GEMINI_API_KEY', 'API_TIMEOUT_MS',
        'CLAUDE_CODE_API_KEY_HELPER_TTL_MS',
      ];
      for (const varName of providerVars) {
        try {
          execSync(`tmux -L ${getManagedTmuxSocketName()} set-environment -gu ${varName}`, { stdio: 'ignore' });
        } catch {
          // No server running or var not set — fine
        }
      }
    }

    // Regenerate Traefik dynamic config and ensure DNS
    if (traefikEnabled && !options.skipTraefik) {
      try {
        const { generateOverdeckTraefikConfig, ensureProjectCerts, generateTlsConfig, cleanupStaleTlsSections } = await import('../lib/traefik.js');

        // Clean stale tls: sections from older config files
        cleanupStaleTlsSections();

        if (generateOverdeckTraefikConfig()) {
          console.log(chalk.dim('  Regenerated Traefik config from template'));
        }

        // Generate missing certs for registered projects
        const generatedDomains = ensureProjectCerts();
        for (const domain of generatedDomains) {
          console.log(chalk.dim(`  Generated wildcard cert for *.${domain}`));
        }

        // Generate tls.yml from all discovered certs
        if (generateTlsConfig()) {
          console.log(chalk.dim('  Generated TLS config (tls.yml)'));
        }
      } catch {
        console.log(chalk.yellow('Warning: Could not regenerate Traefik config'));
      }

      try {
        const { ensureBaseDomain, detectDnsSyncMethod, syncDnsToWindows } = await import('../lib/dns.js');
        const dnsMethod = (existsSync(configFile) ? (parse(readFileSync(configFile, 'utf-8')) as any).traefik?.dns_sync_method : null) || detectDnsSyncMethod();
        ensureBaseDomain(dnsMethod, traefikDomain);
        if (dnsMethod === 'wsl2hosts') {
          syncDnsToWindows().catch(() => {});
        }
      } catch {
        console.log(chalk.yellow(`Warning: Could not ensure DNS for ${traefikDomain}`));
      }
    } else if (!traefikEnabled) {
      // Detect orphaned Traefik container
      try {
        const containerCheck = execSync(
          'docker ps --filter "name=overdeck-traefik" --format "{{.Names}}" 2>/dev/null',
          { encoding: 'utf-8' }
        ).trim();
        if (containerCheck.includes('overdeck-traefik')) {
          console.log(chalk.yellow('⚠ Traefik container is running but traefik.enabled is not set in config'));
          console.log(chalk.yellow('  Run `pan install` to configure Traefik, or `pan down` to stop it\n'));
        }
      } catch {
        // Docker not available, ignore
      }
    }

    // Start Traefik if enabled
    if (traefikEnabled && !options.skipTraefik) {
      const traefikDir = join(process.env.HOME || '', '.overdeck', 'traefik');
      if (existsSync(traefikDir)) {
        console.log(chalk.dim('Starting Traefik...'));
        // PAN-4299: external network + ports on the configured bind address; a changed file needs `up -d` to recreate.
        const { startTraefikContainer } = await import('./commands/traefik-start.js');
        const result = await startTraefikContainer(traefikDir, { skipWhenRunning: true });
        if (result === 'failed') {
          console.log(chalk.yellow('⚠ Failed to start Traefik (continuing anyway)'));
          console.log(chalk.dim('  Run with --skip-traefik to suppress this message\n'));
        } else {
          if (result === 'already-running') console.log(chalk.dim('Traefik already running'));
          console.log(chalk.green('✓ Traefik started'));
          console.log(chalk.dim(`  Dashboard: https://traefik.${traefikDomain}:8080\n`));
        }
      }
    }

    // Determine which mode to use
    const hasBundledDashboard = await ensureDashboardBundle(
      bundledServer,
      bundledFrontendIndex,
      srcDashboard,
    );
    const isProduction = hasBundledDashboard;
    const isDevelopment = existsSync(srcDashboard);

    if (!isProduction && !isDevelopment) {
      console.error(chalk.red('Error: Dashboard not found'));
      console.error(chalk.dim('This may be a corrupted installation. Try reinstalling @overdeck/core.'));
      return exitCli(1);
    }

    // Check npm is available (only needed for development mode)
    if (isDevelopment && !isProduction) {
      try {
        execSync('npm --version', { stdio: 'pipe' });
      } catch {
        console.error(chalk.red('Error: npm not found in PATH'));
        console.error(chalk.dim('Make sure Node.js and npm are installed and in your PATH'));
        return exitCli(1);
      }
    }

    // Check for installed Electron app — launch it instead of bare server
    const electronAppPath = (() => {
      const home = process.env.HOME || process.env.USERPROFILE || '';
      const candidates: string[] = [];

      if (process.platform === 'linux') {
        // Installed AppImage or symlink in standard locations
        candidates.push(
          join(home, '.local', 'bin', 'overdeck'),
          join(home, '.local', 'share', 'applications', 'overdeck'),
          '/usr/local/bin/overdeck',
          '/opt/overdeck/overdeck',
        );
        // Glob-style: $HOME/Applications/Overdeck*.AppImage
        try {
          const appsDir = join(home, 'Applications');
          const { readdirSync } = require('fs') as typeof import('fs');
          if (existsSync(appsDir)) {
            const appImages = readdirSync(appsDir).filter(
              (f: string) => f.startsWith('Overdeck') && f.endsWith('.AppImage'),
            );
            for (const f of appImages) candidates.push(join(appsDir, f));
          }
        } catch {
          // ignore
        }
      } else if (process.platform === 'darwin') {
        candidates.push(
          '/Applications/Overdeck.app/Contents/MacOS/Overdeck',
          join(home, 'Applications', 'Overdeck.app', 'Contents', 'MacOS', 'Overdeck'),
        );
      } else if (process.platform === 'win32') {
        const localApp = process.env.LOCALAPPDATA || '';
        candidates.push(join(localApp, 'Programs', 'overdeck', 'Overdeck.exe'));
      }

      return candidates.find((p) => existsSync(p)) ?? null;
    })();

    const { startPostLaunchSidecars, ensureHerdrBeforeDashboard } = await import('./up-sidecars.js');
    const startUpSidecars = () => startPostLaunchSidecars({ selfCli: fileURLToPath(import.meta.url), projectRoot: process.cwd() });
    await ensureHerdrBeforeDashboard({ uid: process.getuid?.(), env: applyBootGateEnv({ ...process.env }, options) }); // PAN-3956: before the dashboard, so its pane feed finds a server

    async function openDashboardInBrowser(url: string): Promise<void> {
      if (options.open === false) return;

      try {
        const [{ openBrowser }, { layer: nodeServicesLayer }] = await Promise.all([
          import('../lib/browser.js'),
          import('@effect/platform-node/NodeServices'),
        ]);
        await Effect.runPromise(openBrowser(url).pipe(Effect.provide(nodeServicesLayer)));
        console.log(chalk.green('✓ Dashboard opened in browser'));
      } catch {
        console.log(chalk.dim(`  Open your browser to: ${url}`));
      }
    }

    if (electronAppPath && options.open !== false) {
      console.log(chalk.dim(`\nLaunching Overdeck desktop app...`));
      console.log(chalk.dim(`  ${electronAppPath}`));
      const { spawn } = await import('child_process');
      const electronEnv = applyBootGateEnv({ ...process.env }, options);
      const child = spawn(electronAppPath, [], {
        detached: true,
        stdio: 'ignore',
        env: electronEnv,
      });

      const launchSucceeded = await new Promise<boolean>((resolve) => {
        let settled = false;
        const settle = (value: boolean) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };

        child.once('error', (err) => {
          console.warn(chalk.yellow(`⚠ Could not launch desktop app: ${err.message}`));
          console.warn(chalk.dim('  Falling back to bare server mode'));
          settle(false);
        });

        setTimeout(() => settle(true), 100);
      });

      if (launchSucceeded) {
        child.unref();
        console.log(chalk.green('✓ Desktop app launched'));
        await startUpSidecars();
        return;
      }
    }

    const { stopDashboard, readPlatformConfig } = await import('../lib/platform-lifecycle.js');
    const platformConfig = readPlatformConfig();
    await stopDashboard({
      ...platformConfig,
      dashboardPort,
      dashboardApiPort,
      traefikEnabled,
      traefikDomain,
    });

    // Start dashboard
    if (isProduction) {
      console.log(chalk.dim('Starting dashboard (bundled mode)...'));
    } else {
      console.log(chalk.dim('Starting dashboard (development mode)...'));
    }

    // Dashboard server MUST run under Node 22, not Bun.
    // Reason: node-pty (used by /ws/terminal for live tmux streaming) is a native
    // Node addon. Under Bun's native addon compat layer, the PTY spawns but exits
    // immediately (code 0), breaking the terminal panel for all workspaces.
    // Additionally, the TypeScript source has circular ESM dependencies that Node.js
    // strict ESM rejects but Bun tolerates — so we must run the built dist/server.js,
    // not the raw source via tsx.
    // ensureCompatibleNode() (node-preflight.ts) already relaunched the CLI under
    // a Node >= 22.16 if the shell default was too old, so process.execPath is a
    // guaranteed-compatible, cross-platform Node. Re-resolving via PATH would hand
    // the dashboard the old `node` (no node:sqlite) — the dashboard-boot failure.
    const node22 = process.execPath;

    const dashboardOriginEnv = traefikEnabled
      ? {
          DASHBOARD_URL: `https://${traefikDomain}`,
          OVERDECK_TRAEFIK_ENABLED: '1',
          OVERDECK_TRAEFIK_DOMAIN: traefikDomain,
          OVERDECK_TRUSTED_ORIGINS: [process.env.OVERDECK_TRUSTED_ORIGINS, `https://${traefikDomain}`].filter(Boolean).join(','),
        }
      : {};
    const { SERVER_MALLOC_ENV } = await import('../lib/server-malloc-env.js');
    const dashboardBootEnv = applyBootGateEnv({ ...SERVER_MALLOC_ENV, ...process.env }, options);
    if (options.seedFromLegacy) {
      dashboardBootEnv.OVERDECK_SEED_FROM_LEGACY = '1';
      console.log(chalk.yellow('  [--seed-from-legacy] local database will be seeded from the legacy database (conversations + in-flight state)'));
    }

    if (options.detach) {
      // Run in background
      const { openDashboardLogStdio } = await import('../lib/platform-lifecycle.js');
      const child = spawn(node22, [bundledServer], {
            detached: true, cwd: restartModule.resolvePrimaryDashboardIdentity().repoRoot,
            stdio: openDashboardLogStdio(),
            env: {
              ...dashboardBootEnv,
              ...dashboardOriginEnv,
              DASHBOARD_PORT: String(dashboardPort),
              API_PORT: String(dashboardApiPort),
              PORT: String(dashboardApiPort),
              OVERDECK_MODE: isProduction ? 'production' : 'development',
            },
          });

      // Handle spawn errors before unref
      let hasError = false;
      child.on('error', async (err) => {
        hasError = true;
        console.error(chalk.red('Failed to start dashboard in background:'), err.message);
        return exitCli(1);
      });

      // Small delay to catch immediate spawn errors
      setTimeout(() => {
        if (!hasError) {
          child.unref();
        }
      }, 100);

      // Health-gate: poll /api/health before reporting success so a half-started
      // dashboard can't masquerade as healthy. On timeout we log a warning but
      // do NOT tear down CLIProxy below — keeping the system in the best
      // recoverable state (dashboard-side failure, sidecars still usable).
      let readyUrl: string;
      let apiUrl: string;
      let shouldOpenDashboard = true;
      try {
        const resolved = await resolveDashboardReadyUrl({
          traefikEnabled,
          traefikDomain,
          dashboardPort,
          dashboardApiPort, expectedIdentity: restartModule.resolvePrimaryDashboardIdentity(), expectedPid: child.pid,
        });
        readyUrl = resolved.readyUrl;
        apiUrl = resolved.apiUrl;
        console.log(chalk.green(child.pid === undefined ? '✓ Dashboard started in background and passed /api/health — ownership unverified: child pid unavailable' : '✓ Dashboard started in background and passed /api/health'));
        if (traefikEnabled && !resolved.traefikReady) {
          console.log(
            chalk.yellow(
              `⚠ Traefik routing warming up — use ${readyUrl} meanwhile`,
            ),
          );
        }
      } catch (err: any) {
        readyUrl = traefikEnabled
          ? `https://${traefikDomain}`
          : `http://localhost:${dashboardPort}`;
        apiUrl = traefikEnabled
          ? `https://${traefikDomain}/api`
          : `http://localhost:${dashboardApiPort}`;
        shouldOpenDashboard = false;
        console.log(chalk.yellow(`⚠ Dashboard health check did not pass: ${err?.message || err}`));
        console.log(chalk.dim('  CLIProxy and Traefik have been left running — recover with `pan restart --dashboard` once the issue is fixed.'));
      }
      console.log(`  Frontend: ${chalk.cyan(readyUrl)}`);
      console.log(`  API:      ${chalk.cyan(apiUrl)}`);
      if (shouldOpenDashboard) {
        await openDashboardInBrowser(readyUrl);
      }
    } else {
      // Run in foreground
      const child = spawn(node22, [bundledServer], {
            stdio: 'inherit', cwd: restartModule.resolvePrimaryDashboardIdentity().repoRoot,
            env: {
              ...dashboardBootEnv,
              ...dashboardOriginEnv,
              DASHBOARD_PORT: String(dashboardPort),
              API_PORT: String(dashboardApiPort),
              PORT: String(dashboardApiPort),
              OVERDECK_MODE: isProduction ? 'production' : 'development',
            },
          });

      child.on('error', async (err) => {
        console.error(chalk.red('Failed to start dashboard:'), err.message);
        return exitCli(1);
      });

      let readyUrl: string;
      let apiUrl: string;
      let shouldOpenDashboard = true;
      try {
        const resolved = await resolveDashboardReadyUrl({
          traefikEnabled,
          traefikDomain,
          dashboardPort,
          dashboardApiPort, expectedIdentity: restartModule.resolvePrimaryDashboardIdentity(), expectedPid: child.pid,
        });
        readyUrl = resolved.readyUrl;
        apiUrl = resolved.apiUrl;
        if (traefikEnabled && !resolved.traefikReady) {
          console.log(
            chalk.yellow(
              `⚠ Traefik routing warming up — use ${readyUrl} meanwhile`,
            ),
          );
        }
      } catch (err: any) {
        readyUrl = traefikEnabled
          ? `https://${traefikDomain}`
          : `http://localhost:${dashboardPort}`;
        apiUrl = traefikEnabled
          ? `https://${traefikDomain}/api`
          : `http://localhost:${dashboardApiPort}`;
        shouldOpenDashboard = false;
        console.log(chalk.yellow(`⚠ Dashboard health check did not pass: ${err?.message || err}`));
      }
      console.log(`  Frontend: ${chalk.cyan(readyUrl)}`);
      console.log(`  API:      ${chalk.cyan(apiUrl)}`);
      console.log(chalk.dim('\nPress Ctrl+C to stop\n'));
      if (shouldOpenDashboard) {
        await openDashboardInBrowser(readyUrl);
      }
    }

    await startUpSidecars();
  });

program
  .command('down')
  .description('Stop dashboard (and Traefik if enabled)')
  .option('--skip-traefik', 'Skip Traefik shutdown')
  .action(lazyAction(() => import('./commands/down.js'), 'downCommand'));
registerReloadAndRestartCommands(program);

// Project management commands
await groups.register('project');

// Health command
program
  .command('health')
  .description('Show runtime health of Overdeck services')
  .action(lazyAction(() => import('./commands/system-health.js'), 'systemHealthCommand'));

// Doctor command
const doctorCmd = program
  .command('doctor')
  .description('Check system health and dependencies')
  .option('--strict', 'Exit non-zero if any optional dependency is missing (e.g. Pi binary)')
  .option('--json', 'Print every check as JSON (name, status, message, fix); same exit code as text mode')
  .action(lazyAction(() => import('./commands/doctor.js'), 'doctorCommand'));
doctorCmd
  .command('github-quota')
  .description('Show GitHub API quota use per caller, active pauses, and skipped projects')
  .option('--json', 'Print JSON')
  .action(lazyAction(() => import('./commands/doctor-github-quota.js'), 'doctorGithubQuotaCommand'));

program
  .command('diagnose')
  .description('Collect a redacted diagnostic bundle and start Claude Code or Codex to fix the problem')
  .addOption(new Option('--harness <harness>', 'Harness to start').choices(['claude-code', 'codex']))
  .option('--describe <text>', 'What went wrong, in your words (saved in the bundle)')
  .option('--bundle-only', 'Write the bundle and print its path; do not start a harness')
  .option('--no-issue', 'Do not let the session draft or create an upstream issue')
  .option('--yes', 'Start the harness without asking to confirm the bundle')
  .action(async (options) => {
    // Not `lazyAction`: that forwards every argument Commander passes,
    // including the trailing Command instance, which would land in
    // diagnoseCommand's injectable `deps` parameter and shadow its default.
    const { diagnoseCommand } = await import('./commands/diagnose.js');
    await diagnoseCommand(options);
  });

await groups.register('resources');

// Update command
program
  .command('update')
  .description('Update Overdeck to latest version')
  .option('--check', 'Only check for updates, don\'t install')
  .option('--force', 'Force update even if on latest')
  .action(lazyAction(() => import('./commands/update.js'), 'updateCommand'));

// Cost tracking commands (pan cost today, pan cost sync, etc.)
await groups.register('cost');

// ─── npx overdeck — server + browser launcher ───────────────────────────────
// Low-friction entry point: no Electron required.
// Starts the dashboard server and opens the browser to the dashboard URL.
// Usage: npx overdeck  (or: npx overdeck serve)

program
  .command('serve')
  .description('Start the dashboard server and open it in the default browser (npx launcher)')
  .option('--port <port>', 'Port to listen on', '3011')
  .option('--no-open', 'Do not open a browser')
  .action(lazyAction(() => import('./commands/serve.js'), 'serveCommand'));

await groups.finish();

// PAN-6907: Commander exits throw instead of calling process.exit(), so runCli
// can drain queued output first. All groups are registered by now.
throwOnCommanderExit(program);

// PAN-6443: telemetry loads only after the command finishes (see cli-run.ts).
await runCli({ parse: () => program.parseAsync(process.argv, { from: 'node' }) });
