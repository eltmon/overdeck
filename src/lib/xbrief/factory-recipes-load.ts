/**
 * Loads the trusted workflow manifest and runs the planning-time workflow
 * check (PAN-6516).
 *
 * `.pan/workflows.json` is read at the base revision of the plan home through
 * `readBaseRevisionBlob` (`factory-cases-load.ts`), the same reader as
 * PAN-6512's scenario manifest: never the working tree, never a fetch. An
 * absent manifest is valid and means "built-ins only, empty policy".
 *
 * Opt-in: a plan without `plan.metadata.workflow` returns at once, calling no
 * dep, with the input document object itself.
 *
 * Every failure is a typed value; the exported functions never reject. Pure
 * parsing, resolution, lint and stamping live in `factory-recipes.ts`.
 */

import { canonicalJson } from './factory-cases.js';
import {
  checkPlanScenarios,
  defaultScenarioCheckDeps,
  firstErrorLine,
  readBaseRevisionBlob,
  type ScenarioCheckDeps,
  type ScenarioGit,
} from './factory-cases-load.js';
import {
  applyWorkflowPin,
  EMPTY_PROJECT_WORKFLOWS,
  lintPlanWorkflow,
  parseWorkflowManifest,
  readWorkflowPin,
  resolveWorkflow,
  WORKFLOW_MANIFEST_PATH,
  workflowStamp,
  workflowVersions,
  type PinnedWorkflowSnapshot,
  type TrustedWorkflowManifestResult,
} from './factory-recipes.js';
import type { QualityIssue } from './quality-lint.js';
import type { XBriefDocument } from './types.js';

/** Reads and parses `.pan/workflows.json` at the base revision of `repoRoot`. */
export async function loadTrustedWorkflowManifest(repoRoot: string, baseBranch: string, git?: ScenarioGit): Promise<TrustedWorkflowManifestResult> {
  const blob = await readBaseRevisionBlob(repoRoot, baseBranch, WORKFLOW_MANIFEST_PATH, git);
  if (blob.status === 'invalid') return { status: 'invalid', baseRef: blob.baseRef, baseCommit: blob.baseCommit, errors: [blob.error] };
  if (blob.status !== 'read') return blob;
  const parsed = parseWorkflowManifest(blob.text);
  if (!parsed.ok) return { status: 'invalid', baseRef: blob.baseRef, baseCommit: blob.baseCommit, errors: parsed.errors };
  return { status: 'loaded', baseRef: blob.baseRef, baseCommit: blob.baseCommit, project: parsed.project };
}

export interface WorkflowCheckResult {
  issues: QualityIssue[];
  doc: XBriefDocument;
  changed: boolean;
  stamp: { digest: string; resolved: PinnedWorkflowSnapshot } | null;
  manifest: TrustedWorkflowManifestResult | null;
}

function error(rule: string, message: string): QualityIssue {
  return { itemId: null, rule, message, severity: 'error' };
}

/**
 * Planning-time workflow check: read the pin, load the manifest, resolve the
 * pinned workflow, compare a pin that already carries `digest` and `resolved`
 * (D-3: a difference is `workflow-changed`), then lint the plan. With issues
 * it returns the input `doc` unchanged. Without, it returns the input `doc`
 * itself when the pin already matches, else a stamped copy. Never rejects.
 */
export async function checkPlanWorkflow(workspacePath: string, doc: XBriefDocument, deps: Partial<ScenarioCheckDeps> = {}): Promise<WorkflowCheckResult> {
  const read = readWorkflowPin(doc);
  if (read.status === 'none') return { issues: [], doc, changed: false, stamp: null, manifest: null };
  const refuse = (issues: QualityIssue[], manifest: TrustedWorkflowManifestResult | null): WorkflowCheckResult =>
    ({ issues, doc, changed: false, stamp: null, manifest });
  if (read.status === 'invalid') return refuse([error('workflow-pin-invalid', read.detail)], null);
  const { pin } = read;
  const label = `${pin.id}@${pin.version}`;

  const { git, planHome, baseBranch } = { ...defaultScenarioCheckDeps, ...deps };
  let manifest: TrustedWorkflowManifestResult;
  try {
    const repoRoot = planHome(workspacePath);
    manifest = await loadTrustedWorkflowManifest(repoRoot, baseBranch(repoRoot), git);
  } catch (caught) {
    manifest = { status: 'unavailable', reason: 'plan-home-unresolved', detail: firstErrorLine(caught) };
  }
  if (manifest.status === 'unavailable') {
    return refuse([error('workflow-manifest-unavailable', `${WORKFLOW_MANIFEST_PATH} at the base revision is unavailable (${manifest.reason}): ${manifest.detail}`)], manifest);
  }
  if (manifest.status === 'invalid') {
    return refuse([error('workflow-manifest-invalid', `${WORKFLOW_MANIFEST_PATH} at ${manifest.baseRef} (${manifest.baseCommit}) is invalid: ${manifest.errors.join('; ')}`)], manifest);
  }
  const project = manifest.status === 'loaded' ? manifest.project : EMPTY_PROJECT_WORKFLOWS;

  const resolution = resolveWorkflow(project, pin.id, pin.version);
  if (resolution.status === 'refused') {
    if (resolution.reason === 'unknown-workflow') {
      return refuse([error('workflow-unknown', `workflow ${label} is not a built-in or a workflow in ${WORKFLOW_MANIFEST_PATH}`)], manifest);
    }
    if (resolution.reason === 'unknown-version') {
      const versions = workflowVersions(project, pin.id).join(', ') || 'none';
      return refuse([error('workflow-unknown-version', `workflow ${pin.id} has no version ${pin.version}; available versions: ${versions}`)], manifest);
    }
    return refuse([error('workflow-refused', `workflow ${label} is refused (${resolution.reason}): ${resolution.detail}`)], manifest);
  }

  const stamp = workflowStamp(resolution.workflow);
  const pinned = pin.digest !== undefined && pin.resolved !== undefined;
  const issues: QualityIssue[] = [];
  if (pinned && (pin.digest !== stamp.digest || canonicalJson(pin.resolved) !== canonicalJson(stamp.resolved))) {
    issues.push(error(
      'workflow-changed',
      `workflow ${label} changed since this plan pinned it (its definition was edited in place, or the project policy changed). `
      + 'To re-pin, delete plan.metadata.workflow.digest and plan.metadata.workflow.resolved.',
    ));
  }
  issues.push(...lintPlanWorkflow(doc, resolution.workflow, pin));
  if (issues.length > 0) return refuse(issues, manifest);
  if (pinned) return { issues, doc, changed: false, stamp, manifest };
  return { issues, doc: applyWorkflowPin(doc, stamp), changed: true, stamp, manifest };
}

export interface FactoryPolicyCheckResult {
  issues: QualityIssue[];
  doc: XBriefDocument;
  changed: boolean;
  error: 'xBRIEF workflow check failed' | 'xBRIEF scenario check failed' | null;
}

/** Workflow check, then PAN-6512's checkPlanScenarios on the workflow-stamped document. Never rejects. */
export async function checkPlanFactoryPolicy(workspacePath: string, doc: XBriefDocument, deps: Partial<ScenarioCheckDeps> = {}): Promise<FactoryPolicyCheckResult> {
  const workflowCheck = await checkPlanWorkflow(workspacePath, doc, deps);
  if (workflowCheck.issues.length > 0) return { issues: workflowCheck.issues, doc, changed: false, error: 'xBRIEF workflow check failed' };
  const scenarioCheck = await checkPlanScenarios(workspacePath, workflowCheck.doc, deps);
  if (scenarioCheck.issues.length > 0) return { issues: scenarioCheck.issues, doc, changed: false, error: 'xBRIEF scenario check failed' };
  return { issues: [], doc: scenarioCheck.doc, changed: workflowCheck.changed || scenarioCheck.pins.size > 0, error: null };
}
