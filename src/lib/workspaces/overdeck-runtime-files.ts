/**
 * PAN-5990: the exact files Overdeck writes under a workspace's `.overdeck/`
 * runtime directory, for the closed-issue reaper. The reaper force-removes the
 * folder, so only names a known writer produces count as runtime; any other
 * untracked file under `.overdeck/` (a new file under the tracked
 * `.overdeck/context/`, say) counts as work and keeps the workspace.
 *
 * The `pan done` and spawn gates keep the blanket `.overdeck/` prefix
 * (`isOverdeckWorkspaceRuntimePath`): there the file stays on disk.
 *
 * Writers, as of PAN-5990:
 * - continue.json, spec.vbrief.json: planning (`plan-finalize.ts`, `uat-fixtures/seed.ts`, the plan role)
 * - pending-promotion.json: `plan-finalize.ts`
 * - setup-incomplete: `workspace-manager/setup-marker.ts`
 * - context.md, INFERENCE.md: `pan-dir/context.ts`, `planning/spawn-planning-session.ts`
 * - pipeline.jsonl: `cloister/pipeline-journal.ts`
 * - passed-checks.json: `work/passed-checks.ts`
 * - verification-latest.json, verification/: `cloister/verification-artifact.ts`
 * - test-removal-waiver.json: `cloister/test-skip-waiver.ts`
 * - sast-latest.json: `cloister/sast-run.ts`
 * - stack-pin.json: `workspace/stack-idle-config.ts`; stack-reclaim.lock: `workspace/stack-restore.ts`
 * - keep-folder.json: `workspaces/keep-folder.ts` (PAN-7991)
 * - deft-install.json, deft-lift/, deft-run-summary.jsonl: `deft/` (the summary through `DEFT_RUN_SUMMARY_PATH`)
 * - plan-artifact-backups/: `overdeck/plan-artifact-commit.ts`
 * - config.yaml, projects.yaml, settings.json: `workspace-manager/migration.ts` (copies of `~/.overdeck`)
 * - written-files.json: `workspaces/written-files-record.ts` (PAN-6006)
 * - feedback/NNN-<specialist>-<outcome>.md: `pan-dir/feedback.ts`
 * - context/workspace.md: the workspace context layer, assembled per workspace
 *   and never committed (`context-layers/layers.ts`, `workspace-create.ts`)
 * Committed content (the rest of `context/`, `memory/`) is never listed here.
 */

const RUNTIME_FILES = new Set([
  'continue.json',
  'spec.vbrief.json',
  'pending-promotion.json',
  'setup-incomplete',
  'context.md',
  'INFERENCE.md',
  'pipeline.jsonl',
  'passed-checks.json',
  'verification-latest.json',
  'test-removal-waiver.json',
  'sast-latest.json',
  'stack-pin.json',
  'keep-folder.json',
  'stack-reclaim.lock',
  'deft-install.json',
  'deft-run-summary.jsonl',
  'config.yaml',
  'projects.yaml',
  'settings.json',
  'written-files.json',
]);

/** Temp files the atomic writers above leave behind when interrupted. */
const RUNTIME_TEMP_FILES = [
  /^pending-promotion\.json\.tmp$/,
  /^passed-checks\.json\.\d+\.tmp$/,
  /^context\.md\.tmp$/,
  /^test-removal-waiver\.json\.tmp$/,
  /^deft-install\.json\.\d+\.tmp$/,
];

/** Runtime directories, each with the names its writer produces inside it. */
const RUNTIME_DIR_ENTRIES: Record<string, RegExp> = {
  feedback: /^\d{3}-[^/]+\.md$/,
  context: /^workspace\.md$/,
  verification: /^[^/]+\.json$/,
  'deft-lift': /^[0-9a-f]{16}\.(current|base|other)$/,
  // Plan artifacts moved aside under a timestamp, plus the folder's own `*` ignore file.
  'plan-artifact-backups': /^(\.gitignore|[^/]+\/.+)$/,
};

/** True when `relativePath` (from the checkout root) is a file Overdeck writes under `.overdeck/`. */
export function isOverdeckRuntimeFile(relativePath: string): boolean {
  const normalized = relativePath.trim().replace(/\\/g, '/');
  if (!normalized.startsWith('.overdeck/')) return false;
  const rest = normalized.slice('.overdeck/'.length);
  const slash = rest.indexOf('/');
  if (slash === -1) return RUNTIME_FILES.has(rest) || RUNTIME_TEMP_FILES.some((pattern) => pattern.test(rest));
  const pattern = RUNTIME_DIR_ENTRIES[rest.slice(0, slash)];
  return pattern !== undefined && pattern.test(rest.slice(slash + 1));
}
