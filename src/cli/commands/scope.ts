/**
 * pan scope — xBRIEF lifecycle manual overrides
 *
 * Commands to inspect and move scope xBRIEFs between lifecycle directories.
 * All transitions use `transitionIssueXBrief`, which writes files only and
 * never commits — the caller is responsible for committing the result.
 */

import { exitCli } from '../exit.js';
import { Command } from 'commander';
import chalk from 'chalk';
import { Effect } from 'effect';
import { existsSync, readdirSync, statSync } from 'fs';
import { basename, join, resolve } from 'path';
import {
  listXBriefsByIssueSync,
  resolveIssueWorkspacePlanHome,
  transitionIssueXBrief,
  type FoundXBrief,
  type XBriefTransitionResult,
} from '../../lib/xbrief/lifecycle-io.js';
import { findPlanSync, readPlanSync } from '../../lib/xbrief/io.js';
import { getIssueWorkspacePath } from '../../lib/overdeck/issue-projects.js';
import { resolvePlanHome } from '../../lib/pan-dir/paths.js';
import { readContinueState } from '../../lib/xbrief/continue-state.js';
import { listXBriefs, readXBriefDocument } from '../../lib/xbrief/xbrief-index.js';
import { findProjectByPath, listProjectsSync, type ProjectConfig } from '../../lib/projects.js';
import { commitPlanArtifacts, pushPlanArtifacts } from '../../lib/overdeck/plan-artifact-commit.js';
import { surfacePlanArtifactPush } from '../../lib/overdeck/plan-artifact-push-report.js';
import { decideProjectArtifactCommit, keptLocalMessage } from '../../lib/overdeck/project-artifact-policy.js';
import { behaviorRows, formatExpectedBehaviors } from '../../lib/xbrief/expected-behaviors.js';
import { subItemsOf, type XBriefDocument } from '../../lib/xbrief/types.js';
import { resolveScopeProjectOption, resolveScopeProjectPath } from './scope-project.js';
import { duplicateSpecWarning } from './scope-duplicates.js';

export interface ScopeTransitionTarget {
  /** Where the transition writes: the issue's base workspace, or the primary checkout. */
  planHome: string;
  /** True when `planHome` is the primary checkout — the base workspace is gone. */
  onMain: boolean;
  /** The registered project that chose `planHome`; null when none contains it. Omit to look it up by path. */
  project?: ProjectConfig | null;
}

/** The base workspace's plan home when it exists, else the primary checkout (PAN-4225). */
export function resolveScopeTarget(projectPath: string, issueId: string): ScopeTransitionTarget {
  const workspaceHome = resolveIssueWorkspacePlanHome(projectPath, issueId);
  if (workspaceHome) return { planHome: workspaceHome, onMain: false };
  return { planHome: resolvePlanHome(projectPath), onMain: true, project: findProjectByPath(projectPath) };
}

/**
 * Commit and push the spec change when the transition landed on the primary
 * checkout (the base workspace is gone) — the agent that would otherwise
 * commit it no longer exists. Returns a one-line warning to print, or null
 * when nothing needed committing (pattern: src/cli/commands/orders.ts).
 * Commits and pushes only when `decideProjectArtifactCommit` allows it
 * (PAN-6945); otherwise returns the kept-local line as its warning.
 *
 * Stages only `specPath` (the transitioned issue's own spec file), not the
 * whole `.pan/specs/` tree — a primary checkout can carry other issues'
 * stray modified specs (PAN-4224), and this verb must not sweep those into
 * its commit.
 */
export async function finishScopeTransition(
  target: ScopeTransitionTarget,
  specPath: string,
  message: string,
): Promise<string | null> {
  if (!target.onMain) return null;

  const decision = await decideProjectArtifactCommit(target.planHome, { project: target.project });
  if (!decision.commit) return keptLocalMessage('xBRIEF spec', specPath, decision);

  const commit = await commitPlanArtifacts({
    cwd: target.planHome,
    paths: [specPath],
    message,
  });
  if (!commit.committed && commit.reason !== 'nothing to commit') {
    return `Could not commit xBRIEF spec: ${commit.reason}`;
  }
  const push = await pushPlanArtifacts(target.planHome);
  const description = await surfacePlanArtifactPush(push, { planHome: target.planHome, command: 'pan scope' });
  return description ? description.message : null;
}

function formatTransition(result: XBriefTransitionResult, _issueId: string): string {
  const lines: string[] = [];
  if (result.moved) {
    lines.push(`${chalk.green('✓')} Moved xBRIEF ${result.fromDir} → ${result.toDir}`);
  } else {
    lines.push(`${chalk.dim('→')} Already in ${result.toDir}`);
  }
  if (result.statusUpdated) {
    lines.push(`${chalk.green('✓')} Updated plan.status → ${result.toDir}`);
  }
  return lines.join('\n');
}

interface ScopeRow {
  projectKey: string;
  projectPath: string;
  lifecycle: string; // 'proposed' | 'active' | 'completed' | 'cancelled' | 'workspace'
  issueId: string;
  title: string;
  status: string;
  created: string;
  path: string;
}

function safeReadPlan(path: string): XBriefDocument | null {
  try {
    return readPlanSync(path);
  } catch {
    return null;
  }
}

/** Best-effort created date — prefer plan.created, fall back to filename date, then mtime. */
function rowCreatedDate(doc: XBriefDocument | null, filenameDate: string | null, fallbackPath: string): string {
  const planCreated = doc?.plan?.created;
  if (planCreated && typeof planCreated === 'string') {
    const datePart = planCreated.slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(datePart)) return datePart;
  }
  if (filenameDate && /^\d{4}-\d{2}-\d{2}$/.test(filenameDate)) return filenameDate;
  try {
    const st = statSync(fallbackPath);
    return st.mtime.toISOString().slice(0, 10);
  } catch {
    return '          ';
  }
}

function collectLifecycleRows(projectKey: string, projectPath: string) {
  return Effect.gen(function* () {
    const rows: ScopeRow[] = [];
    const entries = yield* listXBriefs(projectPath);
    for (const entry of entries) {
      const doc = yield* readXBriefDocument(entry.path).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      rows.push({
        projectKey,
        projectPath,
        lifecycle: entry.lifecycleDir,
        issueId: (doc?.plan?.id ?? entry.issueId).toUpperCase(),
        title: doc?.plan?.title ?? '(untitled)',
        status: doc?.plan?.status ?? (doc ? 'unknown' : 'corrupt'),
        created: rowCreatedDate(doc, entry.date, entry.path),
        path: entry.path,
      });
    }
    return rows;
  });
}

function collectInFlightRows(projectKey: string, projectPath: string): ScopeRow[] {
  const rows: ScopeRow[] = [];
  const workspacesDir = join(projectPath, 'workspaces');
  if (!existsSync(workspacesDir)) return rows;
  let dirs: string[];
  try {
    dirs = readdirSync(workspacesDir);
  } catch {
    return rows;
  }
  for (const ws of dirs) {
    if (!ws.startsWith('feature-')) continue;
    const wsPath = join(workspacesDir, ws);
    const planPath = findPlanSync(wsPath);
    if (!planPath) continue;
    const doc = safeReadPlan(planPath);
    const inferredId = ws.replace(/^feature-/, '').toUpperCase();
    rows.push({
      projectKey,
      projectPath,
      lifecycle: 'workspace',
      issueId: (doc?.plan?.id ?? inferredId).toUpperCase(),
      title: doc?.plan?.title ?? '(in-flight planning)',
      status: doc?.plan?.status ?? (doc ? 'unknown' : 'corrupt'),
      created: rowCreatedDate(doc, null, planPath),
      path: planPath,
    });
  }
  return rows;
}

function dedupeRows(rows: ScopeRow[]): ScopeRow[] {
  // Prefer lifecycle copy over workspace duplicate when the same issue appears
  // in both. The lifecycle copy is the canonical one. Between two lifecycle
  // rows for the same issue, keep the one whose filename sorts first — the
  // same rule listXBriefsByIssueSync uses — regardless of their status
  // values (PAN-7051).
  const byKey = new Map<string, ScopeRow>();
  for (const r of rows) {
    const key = `${r.projectKey}::${r.issueId}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, r);
      continue;
    }
    const rIsWorkspace = r.lifecycle === 'workspace';
    const existingIsWorkspace = existing.lifecycle === 'workspace';
    if (rIsWorkspace !== existingIsWorkspace) {
      if (existingIsWorkspace) byKey.set(key, r);
      continue;
    }
    if (!rIsWorkspace && basename(r.path) < basename(existing.path)) {
      byKey.set(key, r);
    }
  }
  return Array.from(byKey.values());
}

/** Warns on stderr, once per issue, when `.pan/specs/` held more than one lifecycle row for it (PAN-7051). */
function printListDuplicateWarnings(rows: ScopeRow[]): void {
  const groups = new Map<string, ScopeRow[]>();
  for (const r of rows) {
    if (r.lifecycle === 'workspace') continue;
    const key = `${r.projectKey}::${r.issueId}`;
    const group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => (basename(a.path) < basename(b.path) ? -1 : basename(a.path) > basename(b.path) ? 1 : 0));
    const selected = sorted[0];
    console.error(
      chalk.yellow(
        `⚠ ${group.length} specs found for ${selected.issueId} (${selected.projectKey}); the table shows ${basename(selected.path)}`,
      ),
    );
  }
}

function pad(s: string, w: number): string {
  if (s.length >= w) return s.slice(0, w);
  return s + ' '.repeat(w - s.length);
}

function printRowsTable(rows: ScopeRow[]): void {
  if (rows.length === 0) {
    console.log(chalk.yellow('No scope xBRIEFs found.'));
    return;
  }
  // Column widths
  const idW = Math.max(8, ...rows.map((r) => r.issueId.length));
  const titleW = Math.min(48, Math.max(10, ...rows.map((r) => r.title.length)));
  const statusW = Math.max(7, ...rows.map((r) => r.status.length));
  const lcW = Math.max(9, ...rows.map((r) => r.lifecycle.length));
  const createdW = 10; // YYYY-MM-DD
  const projW = Math.max(7, ...rows.map((r) => r.projectKey.length));

  const sep = '  ';
  const header =
    chalk.bold(pad('ISSUE', idW)) +
    sep +
    chalk.bold(pad('TITLE', titleW)) +
    sep +
    chalk.bold(pad('STATUS', statusW)) +
    sep +
    chalk.bold(pad('LIFECYCLE', lcW)) +
    sep +
    chalk.bold(pad('CREATED', createdW)) +
    sep +
    chalk.bold(pad('PROJECT', projW));
  console.log(header);
  console.log(chalk.dim('─'.repeat(idW + titleW + statusW + lcW + createdW + projW + sep.length * 5)));

  // Sort by project, then lifecycle (proposed→active→completed→cancelled→workspace), then issueId
  const lifecycleOrder: Record<string, number> = {
    proposed: 0,
    active: 1,
    completed: 2,
    cancelled: 3,
    workspace: 4,
  };
  rows.sort((a, b) => {
    const projCmp = a.projectKey.localeCompare(b.projectKey);
    if (projCmp !== 0) return projCmp;
    const lcCmp = (lifecycleOrder[a.lifecycle] ?? 99) - (lifecycleOrder[b.lifecycle] ?? 99);
    if (lcCmp !== 0) return lcCmp;
    return a.issueId.localeCompare(b.issueId);
  });

  for (const r of rows) {
    const lifecycleStr =
      r.lifecycle === 'workspace' ? chalk.magenta(pad(r.lifecycle, lcW)) : chalk.cyan(pad(r.lifecycle, lcW));
    const statusStr = chalk.yellow(pad(r.status, statusW));
    console.log(
      chalk.cyan(pad(r.issueId, idW)) +
        sep +
        pad(r.title, titleW) +
        sep +
        statusStr +
        sep +
        lifecycleStr +
        sep +
        chalk.dim(pad(r.created, createdW)) +
        sep +
        chalk.dim(pad(r.projectKey, projW)),
    );
  }
}

async function listCommand(options: { project?: string }): Promise<void> {
  const resolvedProject = options.project ? resolveScopeProjectOption(options.project) : null;
  const allRows = await Effect.runPromise(Effect.gen(function* () {
    const rows: ScopeRow[] = [];
    if (resolvedProject) {
      const { key, path } = resolvedProject;
      rows.push(...yield* collectLifecycleRows(key, path));
      rows.push(...collectInFlightRows(key, path));
    } else {
      // Enumerate ALL registered projects + their in-flight worktrees.
      const projects = listProjectsSync();
      if (projects.length === 0) {
        console.log(
          chalk.yellow('No projects registered in projects.yaml. Pass --project <key|path> or add a project first.'),
        );
        return rows;
      }
      for (const { key, config } of projects) {
        if (!config.path || !existsSync(config.path)) continue;
        rows.push(...yield* collectLifecycleRows(key, config.path));
        rows.push(...collectInFlightRows(key, config.path));
      }
    }
    return rows;
  }));

  const deduped = dedupeRows(allRows);
  printRowsTable(deduped);
  printListDuplicateWarnings(allRows);
}

/** The issue's specs in `planHome`; warns on stderr when there is more than one. */
function listScopeSpecs(planHome: string, issueId: string, verb: 'showing' | 'changing'): FoundXBrief[] {
  const specs = listXBriefsByIssueSync(planHome, issueId);
  const warning = duplicateSpecWarning(issueId, specs, verb);
  if (warning) console.error(chalk.yellow(`⚠ ${warning}`));
  return specs;
}

async function showCommand(issueId: string, options: { project?: string }): Promise<void> {
  const projectPath = resolveScopeProjectPath(issueId, options.project);
  const upperId = issueId.toUpperCase();
  const [found] = listScopeSpecs(projectPath, upperId, 'showing');
  if (!found) {
    throw new Error(`No xBRIEF found for ${upperId} in ${resolve(projectPath)}`);
  }

  const plan = found.document.plan;

  // Header
  console.log(chalk.bold(`${found.issueId} — ${plan.title}`));
  console.log(`  Lifecycle: ${chalk.cyan(found.lifecycleDir)}`);
  console.log(`  Status:    ${chalk.cyan(plan.status ?? 'unknown')}`);
  console.log(`  Sequence:  ${plan.sequence ?? 0}`);
  console.log(`  UID:       ${chalk.dim(plan.uid ?? '(none)')}`);
  console.log(`  Created:   ${chalk.dim(plan.created ?? '(unknown)')}`);
  console.log(`  Updated:   ${chalk.dim(plan.updated ?? '(unknown)')}`);
  console.log(`  File:      ${chalk.dim(found.path)}`);

  if (plan.references && plan.references.length > 0) {
    console.log();
    console.log(chalk.bold('References:'));
    for (const ref of plan.references) {
      const label = ref.label ? `${ref.label} — ` : '';
      console.log(`  • ${label}${chalk.cyan(ref.uri)}`);
    }
  }

  // Narratives — description, approach, decisions, hazards
  const narratives = plan.narratives ?? {};
  const narrativeKeys = Object.keys(narratives).filter((k) => narratives[k]);
  if (narrativeKeys.length > 0) {
    console.log();
    console.log(chalk.bold('Narratives:'));
    for (const key of narrativeKeys) {
      const value = narratives[key];
      if (!value) continue;
      console.log(`  ${chalk.cyan(key)}:`);
      const lines = String(value).split('\n');
      for (const line of lines) {
        console.log(`    ${line}`);
      }
    }
  }

  // Items — id, title, status, completed, narrative, subItems
  const items = plan.items ?? [];
  const totalSubs = items.reduce((sum, it) => sum + subItemsOf(it).length, 0);
  const completedItems = items.filter((it) => it.status === 'completed').length;
  const completedSubs = items.reduce(
    (sum, it) => sum + subItemsOf(it).filter((s) => s.status === 'completed').length,
    0,
  );
  console.log();
  console.log(
    chalk.bold(
      `Items (${completedItems}/${items.length} completed${totalSubs > 0 ? `, sub-items ${completedSubs}/${totalSubs}` : ''}):`,
    ),
  );
  if (items.length === 0) {
    console.log(chalk.dim('  (none)'));
  }
  for (const it of items) {
    const checkbox = it.status === 'completed' ? chalk.green('✓') : it.status === 'cancelled' ? chalk.dim('×') : chalk.dim('○');
    const completedAt = it.completed ? chalk.dim(` [${it.completed.slice(0, 10)}]`) : '';
    console.log(
      `  ${checkbox} ${chalk.cyan(it.id)}  ${it.title} ${chalk.dim(`(${it.status})`)}${completedAt}`,
    );
    if (it.narrative) {
      const narrativeKeysItem = Object.keys(it.narrative).filter((k) => it.narrative![k]);
      for (const k of narrativeKeysItem) {
        const v = it.narrative[k];
        if (!v) continue;
        console.log(`      ${chalk.dim(k + ':')} ${v.split('\n').join(' ')}`);
      }
    }
    const itSubItems = subItemsOf(it);
    if (itSubItems.length > 0) {
      for (const sub of itSubItems) {
        const subBox =
          sub.status === 'completed' ? chalk.green('✓') : sub.status === 'cancelled' ? chalk.dim('×') : chalk.dim('○');
        const subCompletedAt = sub.completed ? chalk.dim(` [${sub.completed.slice(0, 10)}]`) : '';
        console.log(`      ${subBox} ${chalk.dim(sub.id)}  ${sub.title} ${chalk.dim(`(${sub.status})`)}${subCompletedAt}`);
      }
    }
  }

  const behaviors = behaviorRows(found.document);
  if (behaviors.length > 0) {
    console.log();
    for (const line of formatExpectedBehaviors(behaviors)) console.log(line);
  }

  // Continue-state summary, read from `.pan/continues/` — the workspace's copy
  // on the feature branch first, then the main checkout's.
  const workspacePath = getIssueWorkspacePath(upperId);
  const cs = (workspacePath ? readContinueState(resolvePlanHome(workspacePath), upperId) : null)
    ?? readContinueState(resolvePlanHome(projectPath), upperId);

  console.log();
  console.log(chalk.bold('Continue State:'));
  if (!cs) {
    console.log(chalk.dim('  (no continue file found)'));
    return;
  }
  console.log(`  Decisions: ${cs.decisions.length}`);
  console.log(`  Hazards:   ${cs.hazards.length}`);
  console.log(`  Sessions:  ${cs.sessionHistory.length}`);
  const gitState = cs.gitState;
  if (gitState && (gitState.branch || gitState.sha)) {
    const branch = gitState.branch ? chalk.cyan(gitState.branch) : chalk.dim('(none)');
    const sha = gitState.sha ? chalk.dim(gitState.sha) : chalk.dim('(none)');
    const dirty = gitState.dirty ? chalk.yellow(' [dirty]') : '';
    console.log(`  Git:       ${branch} @ ${sha}${dirty}`);
  }
  if (cs.resumePoint?.description) {
    console.log(`  Resume:    ${cs.resumePoint.description.split('\n')[0]}`);
  }
  if (cs.sessionHistory.length > 0) {
    const last = cs.sessionHistory[cs.sessionHistory.length - 1];
    const ts = last.timestamp ? chalk.dim(last.timestamp) : '';
    const note = last.note ? `  ${last.note}` : '';
    console.log(`  Last:      ${chalk.cyan(last.reason)} ${ts}${note}`);
  }
}

async function printScopeWarning(target: ScopeTransitionTarget, specPath: string, message: string): Promise<void> {
  const warning = await finishScopeTransition(target, specPath, message);
  if (warning) console.log(chalk.yellow(`⚠ ${warning}`));
}

async function proposeCommand(issueId: string, options: { project?: string }): Promise<void> {
  const projectPath = resolveScopeProjectPath(issueId, options.project);
  const target = resolveScopeTarget(projectPath, issueId);
  listScopeSpecs(target.planHome, issueId, 'changing');
  const result = await transitionIssueXBrief(target.planHome, issueId, 'proposed', 'proposed');
  console.log(formatTransition(result, issueId));
  await printScopeWarning(target, result.toPath, `scope: propose ${issueId.toUpperCase()} xBRIEF`);
}

async function approveCommand(issueId: string, options: { project?: string }): Promise<void> {
  const projectPath = resolveScopeProjectPath(issueId, options.project);
  const target = resolveScopeTarget(projectPath, issueId);
  listScopeSpecs(target.planHome, issueId, 'changing');
  const result = await transitionIssueXBrief(target.planHome, issueId, 'active', 'approved');
  console.log(formatTransition(result, issueId));
  await printScopeWarning(target, result.toPath, `scope: approve ${issueId.toUpperCase()} xBRIEF`);
}

async function completeCommand(issueId: string, options: { project?: string }): Promise<void> {
  const projectPath = resolveScopeProjectPath(issueId, options.project);
  const target = resolveScopeTarget(projectPath, issueId);
  listScopeSpecs(target.planHome, issueId, 'changing');
  const result = await transitionIssueXBrief(target.planHome, issueId, 'completed', 'completed');
  console.log(formatTransition(result, issueId));
  await printScopeWarning(target, result.toPath, `scope: complete ${issueId.toUpperCase()} xBRIEF`);
}

async function cancelCommand(issueId: string, options: { project?: string }): Promise<void> {
  const projectPath = resolveScopeProjectPath(issueId, options.project);
  const target = resolveScopeTarget(projectPath, issueId);
  listScopeSpecs(target.planHome, issueId, 'changing');
  const result = await transitionIssueXBrief(target.planHome, issueId, 'cancelled', 'cancelled');
  console.log(formatTransition(result, issueId));
  await printScopeWarning(target, result.toPath, `scope: cancel ${issueId.toUpperCase()} xBRIEF`);
}

async function restoreCommand(issueId: string, options: { project?: string }): Promise<void> {
  const projectPath = resolveScopeProjectPath(issueId, options.project);
  const target = resolveScopeTarget(projectPath, issueId);
  const [found] = listScopeSpecs(target.planHome, issueId, 'changing');
  if (!found) {
    throw new Error(`No xBRIEF found for ${issueId.toUpperCase()} in ${resolve(target.planHome)}`);
  }
  if (found.lifecycleDir !== 'completed' && found.lifecycleDir !== 'cancelled') {
    throw new Error(`xBRIEF is in ${found.lifecycleDir} — restore only works from completed/ or cancelled/`);
  }
  const result = await transitionIssueXBrief(target.planHome, issueId, 'active', 'approved');
  console.log(formatTransition(result, issueId));
  await printScopeWarning(target, result.toPath, `scope: restore ${issueId.toUpperCase()} xBRIEF`);
}

/** Reports a failure as one line, not as an uncaught exception with a stack trace (PAN-7051). */
function scopeAction<A extends unknown[]>(
  run: (...args: A) => Promise<void>,
): (...args: A) => Promise<void> {
  return async (...args) => {
    try {
      await run(...args);
    } catch (error) {
      console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
      await exitCli(1);
    }
  };
}

export function registerScopeCommands(program: Command): void {
  const scope = program.command('scope').description('xBRIEF lifecycle management');

  scope
    .command('list')
    .description('List all scope xBRIEFs across registered projects (lifecycle dirs + in-flight worktrees)')
    .option('--project <key|path>', 'Limit to one project: a registered key or a directory (defaults to all registered projects)')
    .action(scopeAction(listCommand));

  scope
    .command('show <issueId>')
    .description('Display xBRIEF plan + items + continue-state summary')
    .option('--project <key|path>', 'Registered project key or project directory (defaults to the project that owns the issue prefix)')
    .action(scopeAction(showCommand));

  scope
    .command('propose <issueId>')
    .description('Move xBRIEF to proposed/')
    .option('--project <key|path>', 'Registered project key or project directory (defaults to the project that owns the issue prefix)')
    .action(scopeAction(proposeCommand));

  scope
    .command('approve <issueId>')
    .description('Move xBRIEF to active/ and set status approved')
    .option('--project <key|path>', 'Registered project key or project directory (defaults to the project that owns the issue prefix)')
    .action(scopeAction(approveCommand));

  scope
    .command('complete <issueId>')
    .description('Move xBRIEF to completed/')
    .option('--project <key|path>', 'Registered project key or project directory (defaults to the project that owns the issue prefix)')
    .action(scopeAction(completeCommand));

  scope
    .command('cancel <issueId>')
    .description('Move xBRIEF to cancelled/')
    .option('--project <key|path>', 'Registered project key or project directory (defaults to the project that owns the issue prefix)')
    .action(scopeAction(cancelCommand));

  scope
    .command('restore <issueId>')
    .description('Restore xBRIEF from completed/ or cancelled/ to active/')
    .option('--project <key|path>', 'Registered project key or project directory (defaults to the project that owns the issue prefix)')
    .action(scopeAction(restoreCommand));
}
