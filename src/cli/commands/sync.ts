import chalk from 'chalk';
import ora from 'ora';
import { execSync } from 'child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync, statSync, symlinkSync, mkdirSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { loadConfigSync } from '../../lib/config.js';
import { loadConfigSync as loadYamlConfig } from '../../lib/config-yaml.js';
import { ensureSemgrepInstalled, formatSemgrepInstallOutcome, SEMGREP_VERSION } from '../../lib/semgrep/install.js';
import { installIsolationPrerequisites, isolationPrerequisitesReady } from '../../lib/isolation-prereqs/step.js';
import { ensureBrowserEngineStep } from '../../lib/browser/engine-install-step.js';
import { isXBriefFilename, parseXBriefFilename } from '../../lib/xbrief/lifecycle.js';
import { resolveGitHubIssue } from '../../lib/tracker-utils.js';
import { runGh } from '../../lib/github-quota/run-gh.js';
import { backupBeforeSync, resolveBackupKeep } from '../../lib/backup.js';
import {
  planSync,
  executeSync,
  refreshCache,
  migrateStalePersonalContent,
  removeLegacySkills070,
  planHooksSync,
  syncHooks,
  syncStatusline,
  mirrorProjectSkills,
  syncPiSettings,
  syncContextLayers,
  isStartupSyncNeeded,
  writeSyncManifest,
} from '../../lib/sync.js';
import { executeAgentSkills, planAgentSkills } from '../../lib/harness-skill-sync.js';
import { SYNC_TARGET, SYNC_SOURCES, getOverdeckHome, isDevMode, isDeploymentGenerationRoot, packageRoot } from '../../lib/paths.js';
import { checkDevrootDeprecation } from '../../lib/config.js';
import { listProjectsSync } from '../../lib/projects.js';
import { inferMissingProjectTrackers } from '../../lib/projects/infer-tracker.js';
import { cleanupLegacyRuntimeSymlinks, migrateSyncTargets } from '../../lib/config-migration.js';
import { cleanupAgentDirectories } from '../../lib/agent-directory-cleanup.js';
import { migrateOverdeckToPan } from '../../lib/workspace-manager.js';
import { runMultiToolSync, resolveAlsoSyncTools } from '../../lib/multi-tool-sync.js';
import { ensurePlaywrightIsolation, ensureExcalidrawMcp } from '../../lib/claude-mcp.js';
import { resolveProjectContextFile } from '../../lib/context-layers/layers.js';
import { provisionClaudeHooks } from '../../lib/claude-hooks-provision.js';
import { retireTldrHooks } from '../../lib/retired-hooks.js';
import { findLegacyTldrCheckouts, listCandidateCheckouts } from '../../lib/legacy-tldr-cleanup.js';
import { provisionClaudePlugins } from '../../lib/claude-plugins-provision.js';
import { ensureHerdr } from '../../lib/herdr-setup/ensure.js';
import { renderHerdrReport } from '../herdr-report.js';
import { checkSyncSourceFreshness } from '../../lib/sync-source-freshness.js';
import { pruneDanglingGitHookLinks } from '../../lib/git-hooks.js';
import { migrateTraefikCompose } from '../../lib/traefik.js';
import { runOperatorMemorySyncStep } from './memory-sync.js';
import { writePanCliShims } from '../../lib/pan-cli-shim.js';
import { ensurePanOnShellPath } from '../../lib/pan-shell-path.js';
import { logPanShellPath } from '../pan-path-step.js';

// Bundled git hooks distributed to registered projects (PAN-1201: sync-sources/).
const BUNDLED_GIT_HOOKS_DIR = SYNC_SOURCES.gitHooks;

/** PAN-2630/PAN-7056: writes the pan/overdeck PATH shim, then adds it to the shell's own PATH. A failure never fails the sync. */
export async function syncPanCliShimStep(deps: {
  write: typeof writePanCliShims;
  ensurePath: typeof ensurePanOnShellPath;
  log: (line: string) => void;
}): Promise<void> {
  const result = await deps.write();
  if (result.status === 'written') {
    deps.log(chalk.dim(`pan shim → ${result.dir}`));
    try {
      logPanShellPath(await deps.ensurePath(), deps.log);
    } catch (err) {
      deps.log(chalk.yellow(`pan PATH setup failed: ${err instanceof Error ? err.message : String(err)}`));
    }
    return;
  }
  const reason = result.status === 'missing-bundle' ? `CLI bundle missing at ${result.bundle}` : result.message;
  deps.log(chalk.yellow(`pan shim not written: ${reason}`));
}

// Helper to check if a command exists
function checkCommand(cmd: string): boolean {
  try {
    execSync(`which ${cmd}`, { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

interface SyncOptions {
  dryRun?: boolean;
  force?: boolean;
  diff?: boolean;
  backupOnly?: boolean;
  ifChanged?: boolean;
}

export async function syncCommand(options: SyncOptions): Promise<void> {
  const timings: Array<{ phase: string; ms: number }> = [];
  function time<T>(phase: string, fn: () => T): T {
    const start = performance.now();
    try {
      return fn();
    } finally {
      timings.push({ phase, ms: Math.round(performance.now() - start) });
    }
  }
  async function timeAsync<T>(phase: string, fn: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      timings.push({ phase, ms: Math.round(performance.now() - start) });
    }
  }
  function printTimings(): void {
    if (timings.length === 0) return;
    const summary = timings.map((t) => `${t.phase}=${t.ms}ms`).join(', ');
    console.log(chalk.dim(`[sync-timing] ${summary}`));
  }

  // PAN-3327: the global `pan` symlink resolves into a `pan reload` deployment
  // generation, which is a detached worktree frozen at the commit it was built
  // from. Every path resolved relative to the CLI bundle inherits that freeze,
  // so say plainly which tree sync is about to distribute.
  if (isDeploymentGenerationRoot(packageRoot)) {
    console.log(chalk.yellow(
      'This `pan` is running from a `pan reload` deployment generation, which is frozen at the '
      + 'commit it was built from:',
    ));
    console.log(chalk.dim(`  ${packageRoot}`));
    console.log(
      SYNC_SOURCES.root === join(packageRoot, 'sync-sources')
        ? chalk.yellow(
          '  No checkout was recorded to sync from, so sync will distribute that frozen copy of '
          + 'sync-sources/. Merged hook, rule, and skill fixes will NOT be deployed. Run '
          + '`pan reload` to rebuild the generation from origin/main first.',
        )
        : chalk.dim(`  Syncing from the checkout it was built from: ${SYNC_SOURCES.root}`),
    );
    console.log('');
  }

  // PAN-1201: warn once if the deprecated sync.devroot is still configured.
  const devrootWarning = checkDevrootDeprecation();
  if (devrootWarning) {
    console.log(chalk.yellow(devrootWarning));
    console.log('');
  }

  // PAN-4578: operator memory changes on other machines are not a sync input, so pull
  // before the --if-changed shortcut. Silent when the store is not synced; never throws.
  if (!options.dryRun && !options.backupOnly) await runOperatorMemorySyncStep();
  // PAN-5743: the Overdeck home, its agent and conversation dirs and their launchers are owner-only.
  if (!options.dryRun && !options.backupOnly) await timeAsync('home-permissions', () => import('../../lib/home-permissions.js').then((m) => m.tightenOverdeckHome(getOverdeckHome())));
  // PAN-6196: Settings never shows an implicit default, so write agents.isolation.enabled when absent.
  if (!options.dryRun && !options.backupOnly) await timeAsync('isolation-default', () => import('../../lib/agent-isolation/explicit-default.js').then((m) => m.ensureAgentIsolationEnabledExplicit()));

  // Startup-only shortcut: skip the expensive full sync when inputs are unchanged.
  if (options.ifChanged && !options.force) {
    const gate = isStartupSyncNeeded();
    if (!gate.needed) {
      // PAN-6073: socat is not a sync input, so retry a missing or failed install here.
      if (!(await isolationPrerequisitesReady())) await installIsolationPrerequisites('sync', ora());
      console.log(chalk.dim('[sync] skipped — inputs unchanged'));
      return;
    }
  }

  // PAN-3881: the sources may come from the primary checkout (PAN-3327). When
  // that checkout is behind its upstream or on a feature branch, sync would
  // silently distribute an old tree. Warn only — never pull. A frozen
  // generation's own copy is already covered by the warning above.
  const syncingFrozenGeneration = isDeploymentGenerationRoot(packageRoot)
    && SYNC_SOURCES.root === join(packageRoot, 'sync-sources');
  if (!syncingFrozenGeneration) {
    const freshness = await timeAsync('source-freshness', () => checkSyncSourceFreshness(SYNC_SOURCES.root));
    if (freshness && freshness.warnings.length > 0) {
      console.log(chalk.yellow.bold(`WARNING: pan sync is distributing from ${SYNC_SOURCES.root}, which may be stale:`));
      for (const warning of freshness.warnings) console.log(chalk.yellow(`  - ${warning}`));
      console.log(chalk.dim(`  Update that checkout (e.g. \`git -C ${freshness.checkout} pull --ff-only\` on ${freshness.defaultBranch}) and re-run \`pan sync\`.`));
      console.log('');
    }
  }

  // Dry run mode
  if (options.dryRun) {
    console.log(chalk.bold('Sync Plan (dry run):\n'));

    // Show dev mode status
    if (isDevMode()) {
      console.log(chalk.magenta('Developer mode detected - dev-skills will be synced\n'));
    }

    // Show hooks plan
    const hooksPlan = planHooksSync();
    if (hooksPlan.length > 0) {
      console.log(chalk.cyan(`hooks (bin scripts) from ${SYNC_SOURCES.hooks}:`));
      for (const hook of hooksPlan) {
        const icon = hook.status === 'new'
          ? chalk.green('+')
          : hook.status === 'updated' ? chalk.blue('↻') : chalk.dim('=');
        const label = hook.status === 'new'
          ? ''
          : hook.status === 'updated' ? chalk.dim('[update]') : chalk.dim('[unchanged]');
        console.log(`  ${icon} ${hook.name} ${label}`);
      }
      console.log('');
    }

    // Bundled skills + agents → ~/.claude/
    console.log(chalk.cyan('~/.claude/ (skills + agents):'));
    const plan = planSync();
    const allItems = [...plan.skills, ...plan.agents];
    if (allItems.length === 0) {
      console.log(chalk.dim('  (nothing to sync — check sync-sources/ and run `pan install`)'));
    } else {
      const count = (s: string) => allItems.filter((i) => i.status === s).length;
      console.log(
        `  ${chalk.green(`${count('new')} new`)}, ` +
          `${chalk.blue(`${count('symlink')} update`)}, ` +
          `${chalk.cyan(`${count('adopted')} adopted (legacy pre-manifest installs)`)}, ` +
          `${chalk.dim(`${count('exists')} unchanged`)}, ` +
          `${chalk.yellow(`${count('conflict')} user-modified (skipped)`)}`,
      );
    }
    console.log('');

    console.log(chalk.cyan('~/.agents/skills/ (Codex + Pi + Oh My Pi):'));
    const agentSkillPlan = planAgentSkills();
    const agentCount = (s: string) => agentSkillPlan.filter((i) => i.status === s).length;
    console.log(
      `  ${chalk.green(`${agentCount('new')} new`)}, ` +
        `${chalk.blue(`${agentCount('symlink')} update`)}, ` +
        `${chalk.dim(`${agentCount('exists')} unchanged or user-owned`)}, ` +
        `${chalk.yellow(`${agentCount('conflict')} user-modified (skipped)`)}`,
    );
    console.log('');

    console.log(chalk.cyan('context layers → Overdeck launch artifacts:'));
    console.log(`  ${chalk.blue('↻')} global → ~/.overdeck/context/{claude,pi,codex}-global.md`);

    // Show .pan/skills/ source files for each registered project
    const dryRunProjects = listProjectsSync();
    for (const { config } of dryRunProjects) {
      if (!existsSync(config.path)) continue;
      const panSkillsDir = join(config.path, '.pan', 'skills');
      if (existsSync(panSkillsDir)) {
        const skills = readdirSync(panSkillsDir, { withFileTypes: true })
          .filter(e => e.isDirectory())
          .map(e => e.name);
        if (skills.length > 0) {
          console.log(chalk.cyan(`\n.pan/skills/ (${config.name}):`));
          for (const skillName of skills) {
            console.log(`  ${chalk.green('+')} ${skillName} ${chalk.green('[project-local]')}`);
          }
        }
      }

      // Show multi-tool sync targets
      const tools = resolveAlsoSyncTools(config.path);
      if (tools.length > 0) {
        console.log(chalk.cyan(`\nmulti-tool sync (${config.name}): ${tools.join(', ')}`));
        const panSkillsDirExists = existsSync(join(config.path, '.pan', 'skills'));
        if (panSkillsDirExists) {
          const skills = readdirSync(join(config.path, '.pan', 'skills'), { withFileTypes: true })
            .filter(e => e.isDirectory())
            .map(e => e.name);
          for (const tool of tools) {
            for (const skillName of skills) {
              console.log(`  ${chalk.green('+')} ${skillName} → ${tool}`);
            }
          }
        }
      }
    }

    // Agent directory cleanup preview
    const agentCleanupPreview = await cleanupAgentDirectories({ dryRun: true });
    if (agentCleanupPreview.totalOrphaned > 0) {
      console.log(chalk.cyan(`\nagent cleanup (~/.overdeck/agents/):`));
      console.log(chalk.dim(`  Found ${agentCleanupPreview.totalOrphaned} orphaned directories`));
      for (const name of agentCleanupPreview.wouldRemove) {
        console.log(`  ${chalk.red('✗')} ${name}`);
      }
      for (const name of agentCleanupPreview.protected) {
        console.log(`  ${chalk.yellow('◆')} ${name} ${chalk.dim('(running session)')}`);
      }
    }

    console.log(chalk.cyan('Herdr: would install/verify binary, config, session server, integrations'));
    console.log(chalk.cyan('Browser engine: would download Chromium (about 170 MB) if it is missing'));

    if (loadYamlConfig().config.security.semgrep.enabled) {
      console.log(chalk.cyan(`Semgrep: would install/verify ${SEMGREP_VERSION} at ~/.overdeck/bin/semgrep`));
    }

    console.log('');
    console.log(chalk.dim('Run without --dry-run to apply changes.'));
    printTimings();
    return;
  }

  // Run one-time migration: strip legacy sync targets from config.toml
  const syncMigration = time('migrate-sync-targets', () => migrateSyncTargets());
  if (syncMigration.migrated) {
    if (syncMigration.hadNonClaudeTargets) {
      console.log(chalk.yellow('Config updated: removed non-Claude sync targets (Overdeck now syncs to Claude Code only).'));
    }
  }

  // Run one-time migration: remove Overdeck-managed symlinks from legacy runtime dirs
  const cleanupResult = time('cleanup-legacy-runtimes', () => cleanupLegacyRuntimeSymlinks());
  if (cleanupResult.cleaned.length > 0) {
    console.log(chalk.dim(`Removed ${cleanupResult.total} legacy runtime symlink(s): ${cleanupResult.cleaned.join(', ')}`));
  }

  // One-time migration: remove Overdeck symlinks from ~/.claude/ (devroot replaces this)
  const migration = time('migrate-stale-personal', () => migrateStalePersonalContent());
  if (migration.removedSymlinks.length > 0) {
    console.log(chalk.cyan(`Migrated: removed ${migration.removedSymlinks.length} Overdeck symlink(s) from ~/.claude/`));
    if (migration.preservedUserContent.length > 0) {
      console.log(chalk.dim(`  Preserved ${migration.preservedUserContent.length} user-created item(s)`));
    }
  }

  // 0.7.0 upgrade: remove renamed/deleted legacy skills from ~/.claude/skills/
  const removedLegacy = time('remove-legacy-skills', () => removeLegacySkills070());
  if (removedLegacy.length > 0) {
    console.log(chalk.dim(`Removed ${removedLegacy.length} legacy skill(s) from upgrade to 0.7.0: ${removedLegacy.join(', ')}`));
  }

  const config = loadConfigSync();

  // Create backup if enabled
  if (config.sync.backup_before_sync) {
    const backupSpinner = ora('Creating backup...').start();

    const backupDirs = [
      SYNC_TARGET.skills,
      SYNC_TARGET.commands,
      SYNC_TARGET.agents,
    ];

    const keep = resolveBackupKeep(config.sync.backup_keep);
    const { backup, pruned, pruneError } = time('backup', () => backupBeforeSync(backupDirs, keep));

    if (backup.targets.length > 0) {
      backupSpinner.succeed(`Backup created: ${backup.timestamp}`);
    } else {
      backupSpinner.info('No existing content to backup');
    }
    if (pruned > 0) console.log(chalk.dim(`Pruned ${pruned} old backup(s), keeping ${keep}.`));
    if (pruneError) console.log(chalk.yellow(`Backup prune failed (sync continues): ${pruneError}`));

    if (options.backupOnly) {
      printTimings();
      return;
    }
  }

  // Refresh cache from repo source
  const cacheSpinner = ora('Refreshing cache from repo...').start();
  const cacheResult = time('refresh-cache', () => refreshCache());
  const cacheParts = [];
  if (cacheResult.skills.copied > 0) cacheParts.push(`${cacheResult.skills.copied} skills`);
  if (cacheResult.agents.copied > 0) cacheParts.push(`${cacheResult.agents.copied} agents`);
  if (cacheResult.rules.copied > 0) cacheParts.push(`${cacheResult.rules.copied} rules`);
  if (cacheResult.pruned.length > 0) cacheParts.push(`pruned ${cacheResult.pruned.length} stale`);
  if (cacheResult.keptModified.length > 0) cacheParts.push(`kept ${cacheResult.keptModified.length} user-modified stale`);
  cacheSpinner.succeed(`Cache refreshed: ${cacheParts.length > 0 ? cacheParts.join(', ') : 'up to date'}`);

  // Distribute bundled skills + agents to Claude and native skill bundles to
  // the Agent Skills standard home used by Codex, Pi, and Oh My Pi.
  const spinner = ora('Distributing skills across agent harnesses...').start();
  const result = time('execute-sync', () => executeSync({ force: options.force, diff: options.diff }));
  const agentSkillsResult = time('execute-agent-skills-sync', () =>
    executeAgentSkills({ force: options.force, diff: options.diff }),
  );
  const totalSynced = result.created.length + result.updated.length + result.adopted.length;
  const totalAgentSkillsSynced = agentSkillsResult.created.length + agentSkillsResult.updated.length;
  const adoptionSummary = result.adopted.length > 0
    ? `, ${result.adopted.length} adopted (legacy pre-manifest installs)`
    : '';
  const prunedCount = result.pruned.length + agentSkillsResult.pruned.length;
  const keptModifiedCount = result.keptModified.length + agentSkillsResult.keptModified.length;
  const staleSummary = [
    ...(prunedCount > 0 ? [`pruned ${prunedCount} stale`] : []),
    ...(keptModifiedCount > 0 ? [`kept ${keptModifiedCount} user-modified stale`] : []),
  ];
  const staleSummaryText = staleSummary.length > 0 ? `, ${staleSummary.join(', ')}` : '';

  // Show diffs if requested
  if (result.diffs.length > 0) {
    spinner.info(`Showing diffs for ${result.diffs.length} modified file(s):\n`);
    for (const d of result.diffs) {
      console.log(chalk.cyan(`--- ${d.path} (installed)`));
      console.log(chalk.cyan(`+++ ${d.path} (current on disk)`));
      // Simple line-by-line diff
      const sourceLines = d.sourceContent.split('\n');
      const targetLines = d.targetContent.split('\n');
      const maxLines = Math.max(sourceLines.length, targetLines.length);
      for (let i = 0; i < maxLines; i++) {
        if (sourceLines[i] !== targetLines[i]) {
          if (targetLines[i] !== undefined) console.log(chalk.red(`- ${targetLines[i]}`));
          if (sourceLines[i] !== undefined) console.log(chalk.green(`+ ${sourceLines[i]}`));
        }
      }
      console.log('');
    }
  }

  if (result.conflicts.length + agentSkillsResult.conflicts.length > 0 && !options.force) {
    spinner.warn(`Synced ${totalSynced} Claude items and ${totalAgentSkillsSynced} shared skill files${adoptionSummary}${staleSummaryText}, ${result.conflicts.length + agentSkillsResult.conflicts.length} user-modified (skipped)`);
    console.log('');
    console.log(chalk.yellow('Modified since Overdeck installed:'));
    for (const name of [...result.conflicts, ...agentSkillsResult.conflicts.map((name) => `~/.agents/skills/${name}`)]) {
      console.log(chalk.dim(`  - ${name}`));
    }
    console.log('');
    console.log(chalk.dim('Use --force to overwrite, --diff to see changes.'));
  } else if (result.skipped.length + agentSkillsResult.skipped.length > 0) {
    spinner.succeed(`Synced ${totalSynced} Claude items and ${totalAgentSkillsSynced} shared skill files${adoptionSummary}${staleSummaryText} (${result.skipped.length + agentSkillsResult.skipped.length} unchanged or user-owned)`);
  } else {
    spinner.succeed(`Synced ${totalSynced} Claude items and ${totalAgentSkillsSynced} shared skill files${adoptionSummary}${staleSummaryText}`);
  }

  const replacedVendoredPaths = [
    ...result.replacedVendored.map((name) => `~/.claude/${name}`),
    ...agentSkillsResult.replacedVendored.map((name) => `~/.agents/skills/${name}`),
  ];
  if (replacedVendoredPaths.length > 0) {
    console.log('');
    console.log(chalk.yellow('Replaced locally edited file(s) in vendored skills (edit the OKF skill in eltmon/okf, not in place):'));
    for (const name of replacedVendoredPaths) console.log(chalk.dim(`  - ${name}`));
  }

  const keptModifiedPaths = [
    ...result.keptModified,
    ...agentSkillsResult.keptModified.map((name) => `~/.agents/${name}`),
  ];
  if (keptModifiedPaths.length > 0) {
    console.log('');
    console.log(chalk.yellow('Kept user-modified stale file(s):'));
    for (const name of keptModifiedPaths) console.log(chalk.dim(`  - ${name}`));
  }

  // Render layered context into Overdeck-owned launch artifacts.
  const ctxSpinner = ora('Rendering context layers...').start();
  const ctx = time('context-layers', () => syncContextLayers());
  const ctxParts: string[] = [];
  if (ctx.globalStubCreated) ctxParts.push('seeded global.md');
  if (ctx.claudeGlobalWritten) ctxParts.push('claude-global.md');
  if (ctx.piGlobalWritten) ctxParts.push('pi-global.md');
  if (ctx.codexGlobalWritten) ctxParts.push('codex-global.md');
  if (ctx.errors.length > 0) {
    ctxSpinner.warn(`Context layers rendered with ${ctx.errors.length} error(s)`);
    for (const e of ctx.errors) console.log(chalk.red(`  ✗ ${e}`));
  } else if (ctxParts.length > 0) {
    ctxSpinner.succeed(`Context layers rendered: ${ctxParts.join(', ')}`);
  } else {
    ctxSpinner.info('Context layers already up to date');
  }

  // PAN-4429: unregister the retired TLDR hooks from settings.json (global and
  // checkout-local copies) BEFORE syncHooks' manifest prune deletes their
  // scripts, so Claude Code never points at a missing hook.
  const retired = await timeAsync('retire-tldr-hooks', () => retireTldrHooks({ listCheckouts: listCandidateCheckouts }));
  if (retired.unregistered.length > 0) {
    console.log(chalk.cyan(`Unregistered ${retired.unregistered.length} retired TLDR hook(s)`));
  }
  if (retired.warning) console.log(chalk.yellow(`  ${retired.warning}`));
  const legacyTldrCheckouts = findLegacyTldrCheckouts();
  if (legacyTldrCheckouts.length > 0) {
    console.log(chalk.dim(
      `Overdeck no longer uses TLDR; ${legacyTldrCheckouts.length} checkout(s) still have .venv/.tldr/ directories you can delete by hand if they are not yours.`,
    ));
  }

  // Sync hooks (bin scripts)
  const hooksSpinner = ora('Syncing hooks...').start();
  const hooksResult = time('sync-hooks', () => syncHooks());

  if (hooksResult.errors.length > 0) {
    hooksSpinner.warn(`Synced ${hooksResult.synced.length} hooks, ${hooksResult.errors.length} errors`);
    for (const error of hooksResult.errors) {
      console.log(chalk.red(`  ✗ ${error}`));
    }
  } else if (hooksResult.synced.length > 0) {
    // Name the tree the hooks came from and how many bytes actually moved. A
    // sync that changed nothing must read as such: PAN-3327 shipped a frozen
    // snapshot over itself for hours behind an unqualified success message.
    const changed = hooksResult.changed.length;
    const unchanged = hooksResult.unchanged.length;
    hooksSpinner.succeed(
      `Synced ${hooksResult.synced.length} hooks to ~/.overdeck/bin/ `
      + `(${changed} updated, ${unchanged} unchanged)`,
    );
    console.log(chalk.dim(`  from ${hooksResult.sourceRoot}`));
  } else {
    hooksSpinner.info('No hooks to sync');
  }
  // PAN-3881: hooks deleted from sync-sources/ are removed from ~/.overdeck/bin/
  // (only ones sync wrote, per its manifest); edited copies are kept.
  if (hooksResult.pruned.length > 0) {
    console.log(chalk.cyan(`  Removed ${hooksResult.pruned.length} hook(s) whose source was deleted: ${hooksResult.pruned.join(', ')}`));
  }
  if (hooksResult.keptModified.length > 0) {
    console.log(chalk.yellow(`  Kept ${hooksResult.keptModified.length} user-modified hook(s) whose source was deleted: ${hooksResult.keptModified.join(', ')}`));
  }
  if (hooksResult.missingBundles.length > 0) {
    console.log(chalk.yellow(`  Hook bundles not built in ${hooksResult.bundlesDir}: ${hooksResult.missingBundles.join(', ')}. Run npm run build (or pan reload); the deployed copies were left in place.`));
  }

  // Registration is as important as copying the scripts. Repair the complete
  // global hook table on every explicit sync so upgrades cannot leave an old
  // heartbeat hook present while SessionStart is still missing.
  const hookRegistrationSpinner = ora('Registering Claude Code hooks...').start();
  const hookProvision = await timeAsync('register-claude-hooks', () => provisionClaudeHooks());
  if (!hookProvision.ok) {
    hookRegistrationSpinner.warn(`Claude Code hooks unavailable: ${hookProvision.reason}`);
  } else if (hookProvision.changed) {
    hookRegistrationSpinner.succeed(`Registered ${hookProvision.registered.length} Claude Code hook(s)`);
  } else {
    hookRegistrationSpinner.info('Claude Code hooks already registered');
  }

  // Bundled Claude Code plugins (sync-sources/plugins.json) install through
  // the `claude plugin` CLI — they are marketplace bundles, not copyable files.
  const pluginSpinner = ora('Provisioning Claude Code plugins...').start();
  const pluginProvision = await timeAsync('provision-claude-plugins', () => provisionClaudePlugins());
  if (!pluginProvision.ok) {
    pluginSpinner.warn(`Claude Code plugins unavailable: ${pluginProvision.reason}`);
  } else if (pluginProvision.errors.length > 0) {
    pluginSpinner.warn(`Installed ${pluginProvision.installed.length} Claude Code plugin(s), ${pluginProvision.errors.length} error(s)`);
    for (const error of pluginProvision.errors) {
      console.log(chalk.red(`  ✗ ${error}`));
    }
  } else if (pluginProvision.installed.length > 0) {
    pluginSpinner.succeed(`Installed Claude Code plugin(s): ${pluginProvision.installed.join(', ')}`);
  } else if (pluginProvision.alreadyInstalled.length > 0) {
    pluginSpinner.info('Claude Code plugins already installed');
  } else {
    pluginSpinner.info('No bundled Claude Code plugins declared');
  }

  // PAN-3956: Herdr is the default terminal backend. Keep its binary, config
  // (resume_agents_on_restore = false), session server and pilot
  // integrations in place. Updates the binary only when no session server
  // runs for this home; never restarts one.
  const herdrSpinner = ora('Verifying Herdr terminal backend...').start();
  try {
    renderHerdrReport(herdrSpinner, await timeAsync('herdr', () => ensureHerdr({ mode: 'sync' })));
  } catch (error) {
    herdrSpinner.warn(`Herdr verification failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  // PAN-4585: opt-in Semgrep CLI. Nothing runs, installs or prints when security.semgrep.enabled is false.
  if (loadYamlConfig().config.security.semgrep.enabled) {
    const semgrepSpinner = ora(`Verifying Semgrep ${SEMGREP_VERSION}...`).start();
    const { level, text } = formatSemgrepInstallOutcome(await timeAsync('semgrep', () => ensureSemgrepInstalled()));
    semgrepSpinner[level](text);
  }

  // A project with no tracker config gets `github_repo` from its GitHub origin
  // remote, so pipeline membership and the Issues panel work without hand edits.
  try {
    for (const project of await inferMissingProjectTrackers()) {
      console.log(chalk.green(`✓ Configured ${project.name}: github_repo ${project.githubRepo} (from its origin remote)`));
    }
  } catch (error) {
    console.log(chalk.yellow(`  ⚠ Tracker auto-detection failed: ${error instanceof Error ? error.message : String(error)}`));
  }

  const projects = listProjectsSync();

  // Check jq availability (required by statusline and specialists)
  if (!checkCommand('jq')) {
    console.log(chalk.yellow('\n  ⚠ jq not found — statusline and other features need it'));
    console.log(chalk.dim('    Install without sudo: curl -fsSL https://overdeck.ai/install | sh\n'));
  }

  if (!options.dryRun) {
    await timeAsync('sync-pan-shim', () => syncPanCliShimStep({ write: writePanCliShims, ensurePath: ensurePanOnShellPath, log: (line) => console.log(line) }));
  }

  // Sync statusline to all runtimes
  const statuslineSpinner = ora('Syncing statusline...').start();
  const statuslineResult = time('sync-statusline', () => syncStatusline());

  if (statuslineResult.errors.length > 0) {
    statuslineSpinner.warn(`Synced statusline to ${statuslineResult.synced.length} runtime(s), ${statuslineResult.errors.length} error(s)`);
    for (const error of statuslineResult.errors) {
      console.log(chalk.red(`  ✗ ${error}`));
    }
  } else if (statuslineResult.synced.length > 0) {
    statuslineSpinner.succeed(`Synced statusline to ${statuslineResult.synced.join(', ')}`);
  } else {
    statuslineSpinner.info('No statusline script found (scripts/statusline.sh)');
  }

  // Check and install mkcert if missing
  if (!checkCommand('mkcert')) {
    const mkcertSpinner = ora('Installing mkcert...').start();
    try {
      const binDir = join(homedir(), '.local', 'bin');
      mkdirSync(binDir, { recursive: true });
      const mkcertPath = join(binDir, 'mkcert');
      const arch = process.arch === 'x64' ? 'amd64' : process.arch;
      execSync(`curl -sL "https://github.com/FiloSottile/mkcert/releases/latest/download/mkcert-v1.4.4-linux-${arch}" -o "${mkcertPath}" && chmod +x "${mkcertPath}"`, {
        stdio: 'pipe',
        timeout: 60000,
      });
      mkcertSpinner.succeed('mkcert installed');
    } catch {
      mkcertSpinner.warn('Failed to install mkcert - run: https://github.com/FiloSottile/mkcert/releases');
    }
  }

  // PAN-4299: rewrite Traefik's published ports to the configured bind address.
  // File only — the running container picks it up on its next restart.
  try {
    if (loadConfigSync().traefik?.enabled && migrateTraefikCompose()) {
      console.log(chalk.green('✓ Traefik ports now publish on the configured bind address — run `pan restart --traefik` to apply'));
    }
  } catch {
    // Non-fatal — Traefik config is optional
  }

  // Enforce Overdeck-managed MCP server defaults: Playwright --isolated
  // flag (prevents stale zoom/profile state) and the off-the-shelf Excalidraw
  // MCP server (backs the /excalidraw skill). Both helpers are idempotent and
  // mutate the parsed config in place; we only write back if anything changed.
  const mcpPath = join(homedir(), '.claude', 'mcp.json');
  try {
    if (existsSync(mcpPath)) {
      const mcpConfig = JSON.parse(readFileSync(mcpPath, 'utf-8'));
      const playwrightChanged = ensurePlaywrightIsolation(mcpConfig);
      const excalidrawChanged = ensureExcalidrawMcp(mcpConfig);
      if (playwrightChanged || excalidrawChanged) {
        writeFileSync(mcpPath, JSON.stringify(mcpConfig, null, 2) + '\n');
      }
      if (playwrightChanged) {
        console.log(chalk.green('✓ Added --isolated to Playwright MCP (prevents stale zoom/profile state)'));
      }
      if (excalidrawChanged) {
        console.log(chalk.green('✓ Registered Excalidraw MCP server (backs the /excalidraw skill)'));
      }
    }
  } catch {
    // Non-fatal — skip if mcp.json can't be read/written
  }

  // Migrate .overdeck/ → .pan/ and run multi-tool sync in all registered projects
  for (const { config } of projects) {
    if (!existsSync(config.path)) continue;

    // Migrate .overdeck/ subdirs → .pan/
    const migResult = migrateOverdeckToPan(config.path);
    if (migResult.migrated.length > 0) {
      console.log(chalk.cyan(`Migrated .overdeck/ → .pan/ in ${config.name}: ${migResult.migrated.join(', ')}`));
    }
    if (migResult.skipped.length > 0) {
      console.log(chalk.yellow(`Migration skipped (both exist) in ${config.name}: ${migResult.skipped.join(', ')}`));
    }
    for (const err of migResult.errors) {
      console.log(chalk.red(`Migration error in ${config.name}: ${err}`));
    }

    // Multi-tool skill sync (cursor, codex, windsurf, cline, copilot, aider)
    const toolSyncResults = runMultiToolSync(config.path);
    for (const r of toolSyncResults) {
      if (r.written.length > 0) {
        console.log(chalk.cyan(`Synced ${r.written.length} skill(s) to ${r.tool} in ${config.name}`));
      }
      for (const err of r.errors) {
        console.log(chalk.red(`Multi-tool sync error (${r.tool}) in ${config.name}: ${err}`));
      }
    }
  }

  // Sync git hooks to all registered projects (branch protection)
  if (projects.length > 0 && existsSync(BUNDLED_GIT_HOOKS_DIR)) {
    const gitHooksSpinner = ora('Installing git hooks in registered projects...').start();
    let totalInstalled = 0;
    let projectsUpdated = 0;
    const prunedGitHooks: string[] = [];

    for (const { config } of projects) {
      if (!existsSync(config.path)) continue;

      // Find all .git directories (handles polyrepos)
      const gitDirs: string[] = [];

      // Check root
      if (existsSync(join(config.path, '.git')) && statSync(join(config.path, '.git')).isDirectory()) {
        gitDirs.push(join(config.path, '.git'));
      } else {
        // Scan for polyrepo
        try {
          const entries = readdirSync(config.path);
          for (const entry of entries) {
            const entryPath = join(config.path, entry);
            const gitPath = join(entryPath, '.git');
            if (existsSync(gitPath) && statSync(gitPath).isDirectory()) {
              gitDirs.push(gitPath);
            }
          }
        } catch {
          // Skip unreadable directories
        }
      }

      // Install hooks in each git dir
      for (const gitDir of gitDirs) {
        const hooksTarget = join(gitDir, 'hooks');
        if (!existsSync(hooksTarget)) {
          mkdirSync(hooksTarget, { recursive: true });
        }

        // PAN-3881: drop symlinks to git hooks deleted from sync-sources/.
        for (const hook of pruneDanglingGitHookLinks(hooksTarget, BUNDLED_GIT_HOOKS_DIR)) {
          prunedGitHooks.push(join(hooksTarget, hook));
        }

        try {
          const hooks = readdirSync(BUNDLED_GIT_HOOKS_DIR).filter(f =>
            statSync(join(BUNDLED_GIT_HOOKS_DIR, f)).isFile()
          );

          for (const hook of hooks) {
            const source = join(BUNDLED_GIT_HOOKS_DIR, hook);
            const target = join(hooksTarget, hook);

            // Skip if already a symlink to our hook
            if (existsSync(target)) {
              try {
                const { readlinkSync } = await import('fs');
                if (readlinkSync(target) === source) continue;
              } catch {
                // Not a symlink
              }
              // Backup existing
              const { renameSync } = await import('fs');
              try { renameSync(target, `${target}.backup`); } catch {}
            }

            try {
              symlinkSync(source, target);
              totalInstalled++;
            } catch {}
          }
          projectsUpdated++;
        } catch {}
      }
    }

    if (totalInstalled > 0) {
      gitHooksSpinner.succeed(`Installed git hooks in ${projectsUpdated} project(s)`);
    } else {
      gitHooksSpinner.info('Git hooks already up to date');
    }
    if (prunedGitHooks.length > 0) {
      console.log(chalk.cyan(`  Removed ${prunedGitHooks.length} git hook link(s) whose source was deleted: ${prunedGitHooks.join(', ')}`));
    }
  }

  // Pi harness — point Pi's settings file at ~/.claude/skills so it sees the
  // same skills tree we just synced. No-op when Pi is not on PATH (PAN-636).
  const piResult = syncPiSettings();
  if (piResult.status === 'created') {
    console.log(chalk.cyan(`Pi settings: created ${piResult.path.replace(homedir(), '~')}`));
  } else if (piResult.status === 'updated') {
    console.log(chalk.cyan(`Pi settings: merged skills entry into ${piResult.path.replace(homedir(), '~')}`));
  } else if (piResult.status === 'skipped' && piResult.reason === 'existing settings.json is not valid JSON') {
    console.log(chalk.yellow(`Pi settings: ${piResult.path.replace(homedir(), '~')} is not valid JSON — left untouched`));
  }

  // Mirror project-level skills/ → .claude/skills/ for a project that keeps a
  // top-level skills/ tree, so pan sync works from inside such a project.
  const skillsMirror = mirrorProjectSkills(process.cwd());
  const skillsParts: string[] = [];
  if (skillsMirror.added.length > 0) skillsParts.push(`${skillsMirror.added.length} added`);
  if (skillsMirror.updated.length > 0) skillsParts.push(`${skillsMirror.updated.length} updated`);
  if (skillsMirror.removed.length > 0) skillsParts.push(`${skillsMirror.removed.length} removed`);
  if (skillsParts.length > 0) {
    console.log(chalk.cyan(`Skills mirror: ${skillsParts.join(', ')}`));
  }

  // Agent directory cleanup
  const cleanupSpinner = ora('Checking for orphaned agent directories...').start();
  const agentCleanupResult = await cleanupAgentDirectories({ dryRun: false, force: options.force });

  if (agentCleanupResult.totalOrphaned === 0) {
    cleanupSpinner.succeed('No orphaned agent directories found');
  } else {
    const removedCount = agentCleanupResult.removed.length;
    const protectedCount = agentCleanupResult.protected.length;

    if (removedCount > 0) {
      cleanupSpinner.succeed(`Removed ${removedCount} orphaned director${removedCount === 1 ? 'y' : 'ies'}`);
    } else if (protectedCount > 0) {
      cleanupSpinner.info(`Found ${protectedCount} orphaned director${protectedCount === 1 ? 'y' : 'ies'} with running sessions (skipped)`);
    }

    if (agentCleanupResult.protected.length > 0) {
      console.log(chalk.dim(`  Protected (running sessions): ${agentCleanupResult.protected.join(', ')}`));
    }
  }

  // xBRIEF state disagreement audit (PAN-946: workspace-9ny)
  try {
    const auditSpinner = ora('Running xBRIEF state audit...').start();
    const disagreements: Array<{ issueId: string; problem: string; fix: string }> = [];
    const hasGh = checkCommand('gh');

    for (const { config } of projects) {
      if (!existsSync(config.path)) continue;

      const activeDir = join(config.path, 'vbrief', 'active');
      const completedDir = join(config.path, 'vbrief', 'completed');

      // (1) xBRIEF in active/ but tracker says closed
      if (existsSync(activeDir)) {
        const activeFiles = readdirSync(activeDir).filter(
          f => isXBriefFilename(f) && !f.startsWith('continue-')
        );
        for (const file of activeFiles) {
          const parsed = parseXBriefFilename(file);
          if (!parsed) continue;
          const issueId = parsed.issueId.toUpperCase();
          const ghInfo = resolveGitHubIssue(issueId);
          if (ghInfo.isGitHub && hasGh) {
            try {
              const state = (await runGh(
                ['issue', 'view', String(ghInfo.number), '--repo', `${ghInfo.owner}/${ghInfo.repo}`, '--json', 'state', '--jq', '.state'],
                { caller: 'cli', timeout: 10000 }
              )).stdout.trim();
              if (state.toLowerCase() === 'closed') {
                disagreements.push({
                  issueId,
                  problem: 'xBRIEF in active/ but GitHub issue is closed',
                  fix: `pan scope complete ${issueId}`,
                });
              }
            } catch { /* skip if gh fails */ }
          }
        }
      }

      // (2) xBRIEF in completed/ but workspace still exists
      if (existsSync(completedDir)) {
        const completedFiles = readdirSync(completedDir).filter(
          f => isXBriefFilename(f) && !f.startsWith('continue-')
        );
        for (const file of completedFiles) {
          const parsed = parseXBriefFilename(file);
          if (!parsed) continue;
          const issueId = parsed.issueId.toUpperCase();
          const workspacePath = join(config.path, 'workspaces', `feature-${issueId.toLowerCase()}`);
          if (existsSync(workspacePath)) {
            disagreements.push({
              issueId,
              problem: 'xBRIEF in completed/ but workspace worktree still exists',
              fix: `pan close ${issueId}`,
            });
          }
        }
      }

      // (3) tracker shows in-progress but no xBRIEF in active/ (scanning worktrees)
      const workspacesDir = join(config.path, 'workspaces');
      if (existsSync(workspacesDir)) {
        let activeIssueIds = new Set<string>();
        if (existsSync(activeDir)) {
          activeIssueIds = new Set(
            readdirSync(activeDir)
              .filter(f => isXBriefFilename(f) && !f.startsWith('continue-'))
              .map(f => {
                const parsed = parseXBriefFilename(f);
                return parsed ? parsed.issueId.toUpperCase() : '';
              })
              .filter(Boolean)
          );
        }

        const worktreeEntries = readdirSync(workspacesDir, { withFileTypes: true })
          .filter(e => e.isDirectory() && e.name.startsWith('feature-'))
          .map(e => e.name.replace('feature-', '').toUpperCase());

        for (const worktreeIssueId of worktreeEntries) {
          if (activeIssueIds.has(worktreeIssueId)) continue;

          let trackerOpen = false;
          const ghInfo = resolveGitHubIssue(worktreeIssueId);
          if (ghInfo.isGitHub && hasGh) {
            try {
              const state = (await runGh(
                ['issue', 'view', String(ghInfo.number), '--repo', `${ghInfo.owner}/${ghInfo.repo}`, '--json', 'state', '--jq', '.state'],
                { caller: 'cli', timeout: 10000 }
              )).stdout.trim();
              trackerOpen = state.toLowerCase() === 'open';
            } catch { /* skip if gh fails — fall through to heuristic */ }
          }

          // Flag if tracker is open OR if we couldn't check tracker (workspace without active xBRIEF is always suspicious)
          if (trackerOpen || !ghInfo.isGitHub || !hasGh) {
            disagreements.push({
              issueId: worktreeIssueId,
              problem: trackerOpen
                ? 'Tracker shows open but no xBRIEF in active/'
                : 'Workspace exists but no xBRIEF in active/',
              fix: `pan scope approve ${worktreeIssueId}`,
            });
          }
        }
      }
    }

    if (disagreements.length === 0) {
      auditSpinner.succeed('xBRIEF state audit passed — no disagreements');
    } else {
      auditSpinner.warn(`Found ${disagreements.length} xBRIEF state disagreement(s)`);
      for (const d of disagreements) {
        console.log(chalk.yellow(`  ⚠ ${d.issueId}: ${d.problem}`));
        console.log(chalk.dim(`    Fix: ${d.fix}`));
      }
    }
  } catch (auditErr: any) {
    console.warn(`[pan sync] xBRIEF audit failed (non-fatal): ${auditErr?.message ?? auditErr}`);
  }

  // Record the input hash so a future startup sync can skip when nothing changed.
  time('write-sync-manifest', () => writeSyncManifest());

  // PAN-6073: last, so a slow download cannot starve the steps above; bubblewrap is only reported.
  await timeAsync('browser-engine', () => ensureBrowserEngineStep('sync', ora())); // PAN-6336
  await timeAsync('isolation-prereqs', () => installIsolationPrerequisites('sync', ora()));

  printTimings();
}
