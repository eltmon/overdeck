/**
 * `pan backlog write-sequence <file>` (PAN-5357 WI-2).
 *
 * Validates a SequenceDoc JSON file, writes it to `.pan/backlog/sequence.md`
 * (see `writeSequenceMd`, which skips the rewrite when only `generatedAt`
 * would change and refuses a dependency cycle, PAN-6394 D-8), deletes the
 * file at `file` when it is exactly the sequencer's result path (FR-10;
 * never on a refusal, and never another argument), then commits and pushes
 * `.pan/backlog/sequence.md` and `.pan/backlog/.gitignore` (never the scratch
 * files, PAN-1999 FR-10) as always — an unchanged write leaves `commitPlanArtifacts`
 * nothing to stage, so no-op commits stop without skipping the commit/push
 * calls that recover a prior write that failed to commit or push (D3) — but
 * only when `decideProjectArtifactCommit` allows it (PAN-6945); otherwise the
 * write stays local and the reason goes to stderr.
 */

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import chalk from 'chalk';
import { exitCli } from '../exit.js';
import { parseSequenceJson } from '../../lib/backlog/types.js';
import { writeSequenceMd, sequenceResultPath } from '../../lib/backlog/sequence-io.js';
import { SequenceCycleError } from '../../lib/backlog/sequence-canonical.js';
import { commitPlanArtifacts, pushPlanArtifacts } from '../../lib/overdeck/plan-artifact-commit.js';
import { surfacePlanArtifactPush } from '../../lib/overdeck/plan-artifact-push-report.js';
import { decideProjectArtifactCommit, keptLocalMessage } from '../../lib/overdeck/project-artifact-policy.js';
import { resolvePlanHome } from '../../lib/pan-dir/paths.js';
import { findProjectByPath } from '../../lib/projects.js';

export async function backlogWriteSequenceCommand(file: string, opts: { projectRoot?: string }): Promise<void> {
  const projectRoot = opts.projectRoot ?? process.cwd();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf-8'));
  } catch (e) {
    console.error(chalk.red(`Error: could not read ${file}: ${e instanceof Error ? e.message : String(e)}`));
    return exitCli(1);
  }
  const result = parseSequenceJson(raw);
  if (!result.ok) {
    console.error(chalk.red(`Validation error: ${result.error}`));
    return exitCli(1);
  }

  let written: boolean;
  try {
    ({ written } = writeSequenceMd(projectRoot, result.doc));
  } catch (e) {
    if (e instanceof SequenceCycleError) {
      console.error(chalk.red(`Validation error: ${e.message}`));
      return exitCli(1);
    }
    throw e;
  }
  // FR-10: the sequencer's own result file is scratch once it has been
  // written — delete only the exact result-file path, never another argument.
  if (resolve(file) === resolve(sequenceResultPath(projectRoot))) rmSync(file, { force: true });
  // Whoever writes a .pan/ artifact commits it; the sequence commit is pushed too (PAN-3923).
  // PAN-5357 D3: commit and push even when unchanged. An untouched file gives git
  // nothing to commit, and a write that failed to commit or push earlier still lands.
  const planHome = resolvePlanHome(projectRoot);
  const decision = await decideProjectArtifactCommit(planHome, { project: findProjectByPath(projectRoot) });
  if (!decision.commit) {
    if (written) console.log(chalk.green(`✓ Wrote .pan/backlog/sequence.md (${result.doc.nodes.length} nodes, pass=${result.doc.pass})`));
    else console.log(chalk.green('✓ .pan/backlog/sequence.md unchanged (only generatedAt differs), not committed'));
    console.error(chalk.yellow(`  ${keptLocalMessage('Backlog sequence', join(planHome, '.pan', 'backlog', 'sequence.md'), decision)}`));
    return;
  }
  // PAN-1999 FR-10: stage only the sequence and the backlog .gitignore, never
  // the scratch files. `git add` fails on a pathspec that matches nothing, so a
  // .gitignore no spawn has written yet is left out.
  const paths = ['.pan/backlog/sequence.md', '.pan/backlog/.gitignore'].filter((p) => existsSync(join(planHome, p)));
  const commit = await commitPlanArtifacts({ cwd: planHome, paths, message: 'chore(workspace): backlog sequence' });
  if (written) {
    console.log(chalk.green(`✓ Wrote .pan/backlog/sequence.md (${result.doc.nodes.length} nodes, pass=${result.doc.pass})`));
  } else if (commit.committed) {
    console.log(chalk.green('✓ .pan/backlog/sequence.md unchanged; committed an earlier uncommitted sequence write'));
  } else {
    console.log(chalk.green('✓ .pan/backlog/sequence.md unchanged (only generatedAt differs), not committed'));
  }
  if (!commit.committed && commit.reason !== 'nothing to commit') {
    console.error(chalk.yellow(`  ⚠ Could not commit the sequence: ${commit.reason}`));
  } else {
    const push = await pushPlanArtifacts(planHome);
    const description = await surfacePlanArtifactPush(push, { planHome, command: 'pan backlog write-sequence' });
    if (description) console.error(chalk.yellow(`  ⚠ Sequence push: ${description.message}`));
  }
}
