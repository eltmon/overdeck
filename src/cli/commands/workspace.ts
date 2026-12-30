import { Command } from 'commander';
import { createCommand } from './workspace-create.js';
import { destroyCommand, listCommand } from './workspace-list.js';
import { addRepoCommand, removeRepoCommand, updateCommand, useConfigCommand } from './workspace-maintenance.js';
import {
  migrateCommand,
  sshCommand,
  startCommand,
  stopCommand,
  syncAuthCommand,
} from './workspace-remote.js';
import { workspaceMainCommand, workspaceNewCommand, workspaceRelocateCommand } from './workspace-scratch.js';
import { workspaceActivateCommand, workspaceArchiveCommand, workspaceGetCommand } from './workspace-lifecycle.js';

export { destroyCommand } from './workspace-list.js';

export function registerWorkspaceCommands(program: Command): void {
  const workspace = program.command('workspace').description('Workspace management');

  workspace
    .command('create <issueId>')
    .description('Create workspace for issue')
    .option('--dry-run', 'Show what would be created')
    .option('--no-skills', 'Skip skills/agents installation')
    .option('--labels <labels>', 'Comma-separated labels for routing (e.g., docs,marketing)')
    .option('--project <path>', 'Explicit project path (overrides registry)')
    .option('--docker', 'Start Docker containers after workspace creation')
    .option('--remote', 'Create workspace on remote VM (Fly.io)')
    .option('--local', 'Create workspace locally (explicit override)')
    .option(
      '--member-project <key>',
      'Attach a registered project as a member worktree of this issue (repeatable)',
      (key: string, keys: string[] = []) => [...keys, key],
    )
    .action(createCommand);

  workspace
    .command('migrate <issueId>')
    .description('Migrate workspace between local and remote (stops+pauses the local agent, commits and pushes all work first)')
    .option('--to <location>', 'Target location: "remote" or "local" (default: auto-detect from current location)')
    .option('--keep', 'Keep the source workspace after migration')
    .option('--force', 'Overwrite an existing destination workspace / ignore branch-drift guard')
    .action(migrateCommand);

  workspace
    .command('ssh <issueId>')
    .description('SSH into remote workspace VM')
    .action(sshCommand);

  workspace
    .command('sync-auth <issueId>')
    .description('Sync Claude Code credentials to remote workspace')
    .action(syncAuthCommand);

  workspace
    .command('start <issueId>')
    .description('Start a stopped remote workspace')
    .action(startCommand);

  workspace
    .command('stop <issueId>')
    .description('Stop (hibernate) a remote workspace')
    .action(stopCommand);

  workspace
    .command('list')
    .description('List all workspaces')
    .option('--json', 'Output as JSON')
    .option('--all', 'List workspaces across all registered projects')
    .option('--kind <kind>', 'Filter by workspace kind (main|issue|scratch), reading through the resolver')
    .option('--archived', 'Include archived workspaces (only applies with --kind)')
    .option('--stale', 'Show reclaim candidates: merged branches still on disk, with sizes')
    .action(listCommand);

  workspace
    .command('destroy <issueId>')
    .description('Destroy workspace (all shapes by default: base, strike, and slot worktrees)')
    .option('--force', 'Force removal even with uncommitted changes')
    .option('--project <path>', 'Explicit project path (overrides registry)')
    .option('--shape <shape>', 'Limit to one shape: base|strike|slot|all (default: all)')
    .option('--purge-memory', 'Also permanently delete the workspace\'s memory home (irreversible)')
    .action(destroyCommand);

  workspace
    .command('new <name>')
    .description('Create a scratch workspace (shared dir by default; --isolated for a git worktree)')
    .option('--project <key>', 'Registered project key (defaults to the sole project, or the one resolved from cwd)')
    .option('--isolated', 'Create an isolated git worktree instead of sharing the project directory')
    .option('--parent-branch <branch>', 'Parent branch for the isolated worktree (default: inferred from the project\'s current branch)')
    .option('--target-path <dir>', 'Target an existing directory as the workspace path (rejects --isolated)')
    .option('--origin <origin>', 'Who the workspace is for: operator (listed in the sidebar) or agent (hidden). Default: agent inside an Overdeck agent or conversation, else operator. Pass --origin operator when the operator asked for the workspace.')
    .option('--dry-run', 'Print the resolved intent as JSON and create nothing')
    .action(workspaceNewCommand);

  workspace
    .command('main')
    .description('Resolve or create the project\'s singleton main workspace')
    .option('--project <key>', 'Registered project key (defaults to the sole project, or the one resolved from cwd)')
    .action(workspaceMainCommand);

  workspace
    .command('get <ws>')
    .description('Show a workspace row by id')
    .action(workspaceGetCommand);

  workspace
    .command('activate <ws>')
    .description('Touch a workspace\'s last-accessed time and print its layout hint')
    .action(workspaceActivateCommand);

  workspace
    .command('archive <ws>')
    .description('Archive a workspace (reversible; refuses kind=main)')
    .action(workspaceArchiveCommand);

  workspace
    .command('relocate <ws>')
    .description('Point a workspace at a new path (refuses kind=issue; kind=main requires --force)')
    .option('--path <dir>', 'New path (must be an existing directory)')
    .option('--force', 'Allow relocating the main workspace, diverging it from projects.yaml')
    .action(workspaceRelocateCommand);

  // Re-render `<workspace>/.devcontainer/` from the project's compose
  // template. Idempotent. The single source of truth for how the
  // devcontainer files look — used by project-specific bootstrap scripts
  // (e.g. MYN's `infra/new-feature`) instead of duplicating the render in
  // bash + `sed`. See MIN-848.
  workspace
    .command('render-devcontainer <featureName>')
    .description('Re-render <workspace>/.devcontainer/ from the project compose template')
    .option('--project <key>', 'Project key in projects.yaml (e.g. mind-your-now)')
    .option('--workspace <path>', 'Override the inferred workspace path')
    .option('--json', 'Emit JSON instead of human-readable output')
    .action(
      async (
        featureName: string,
        opts: { project?: string; workspace?: string; json?: boolean },
      ) => {
        const { workspaceRenderDevcontainerCommand } = await import(
          './workspace-render-devcontainer.js'
        );
        await workspaceRenderDevcontainerCommand(featureName, opts);
      },
    );

  // The ONLY allowed call site for `git clean -fd` against a workspace.
  // Refuses to run if stdin is not a TTY. Lists what would be deleted, asks
  // the user to type the issue ID to confirm, then runs the chokepointed
  // `runGitClean(..., userInvoked: true)`. See:
  //   src/lib/safety/dangerous-git-ops.ts
  //   src/cli/commands/workspace-deep-clean.ts
  workspace
    .command('deep-clean <issueId>')
    .description(
      'Interactive: git clean -fd against a workspace (preserves protected paths)',
    )
    .option('--yes', 'Skip confirmation prompt (still requires a TTY)')
    .action(async (issueId: string, opts: { yes?: boolean }) => {
      const { workspaceDeepCleanCommand } = await import('./workspace-deep-clean.js');
      await workspaceDeepCleanCommand(issueId, opts);
    });

  workspace
    .command('rebuild <issueId>')
    .description('Tear down, re-render, and restart a single workspace Docker stack (named volumes are kept)')
    .option('--wipe-volumes', "Also delete the stack's named volumes, such as its database data (cannot be undone)")
    .action(async (issueId: string, opts: { wipeVolumes?: boolean }) => {
      const { workspaceRebuildCommand } = await import('./workspace-rebuild.js');
      await workspaceRebuildCommand(issueId, opts);
    });

  workspace
    .command('up <issueId>')
    .description("Start a workspace's stopped Docker containers (idle-stopped or reclaimed); --ui also starts its UI containers")
    .option('--ui', 'Also create and start the workspace UI containers (frontend, server) when they do not exist')
    .action(async (issueId: string, opts: { ui?: boolean }) => {
      const { workspaceUpCommand } = await import('./workspace-stack.js');
      await workspaceUpCommand(issueId, { ui: opts.ui === true });
    });

  workspace
    .command('pin <issueId>')
    .description("Keep a workspace's Docker containers running: never stop them automatically")
    .action(async (issueId: string) => {
      const { workspacePinCommand } = await import('./workspace-stack.js');
      await workspacePinCommand(issueId);
    });

  workspace
    .command('unpin <issueId>')
    .description("Allow automatic stops of a workspace's idle Docker containers again")
    .action(async (issueId: string) => {
      const { workspaceUnpinCommand } = await import('./workspace-stack.js');
      await workspaceUnpinCommand(issueId);
    });

  workspace
    .command('keep <issueId>')
    .description('Keep the work folder of an issue: Overdeck never removes it automatically')
    .action(async (issueId: string) => {
      const { workspaceKeepCommand } = await import('./workspace-keep.js');
      await workspaceKeepCommand(issueId);
    });

  workspace
    .command('unkeep <issueId>')
    .description('Allow Overdeck to remove the work folder of a finished issue again')
    .action(async (issueId: string) => {
      const { workspaceUnkeepCommand } = await import('./workspace-keep.js');
      await workspaceUnkeepCommand(issueId);
    });

  workspace
    .command('reap')
    .description('List or remove orphaned unhealthy workspace Docker stacks and orphaned workspace networks')
    .option('--days <days>', 'Minimum age in days', '7')
    .option('--apply', 'Remove the containers, networks and caches of stack candidates (a database stays for 7 days) and orphaned workspace networks')
    .option('--yes', 'Skip confirmation when using --apply')
    .action(async (opts: { days?: string; apply?: boolean; yes?: boolean }) => {
      const { workspaceReapCommand } = await import('./workspace-reap.js');
      await workspaceReapCommand(opts);
    });

  workspace
    .command('update <issueId>')
    .description('Update skills/agents/rules in an existing workspace')
    .option('--force', 'Overwrite user-modified files')
    .action(updateCommand);

  workspace
    .command('use-config <issueId>')
    .description('Copy the Overdeck config without keys into a workspace of Overdeck itself, and remove old copies')
    .option('--project <path>', 'Explicit project path (overrides registry)')
    .action(useConfigCommand);

  workspace
    .command('add-repo <workspaceId> [repoNames...]')
    .description('Add configured repositories or register a new repository in a polyrepo workspace')
    .option('--dry-run', 'Show what would be added')
    .option('--group <groupName>', 'Add all repos from a named group (from groups_file)')
    .option('--new <gitUrl>', 'Register a repository that was created during this issue')
    .option('--project <key>', 'Project key: with repo names, --group or --new, overrides the home project; alone, attaches that registered project as a member worktree')
    .action(addRepoCommand);

  workspace
    .command('remove-repo <workspaceId>')
    .description('Remove a clean, unused member project worktree from an issue (operator only)')
    .requiredOption('--project <key>', 'The member project to remove; never the issue\'s home')
    .action(removeRepoCommand);
}
