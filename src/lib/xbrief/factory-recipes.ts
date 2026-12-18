/**
 * Reusable, versioned workflows for xBRIEF plans (PAN-6516).
 *
 * A workflow is a named, versioned list of stage requirements, approval rules,
 * a budget and required scenarios, identified as `<id>@<version>` (`fix@1`).
 * Five built-ins ship in code (`fix`, `feature`, `upgrade`, `migration`,
 * `incident`, each at version 1); a built-in version never changes after it
 * ships, a change is a new version. A project may declare its own workflows
 * and a policy in `.pan/workflows.json` in its plan home.
 *
 * Opt-in: a plan opts in by carrying `plan.metadata.workflow` (the pin). A
 * plan without a pin never reaches this module's resolution, so nothing
 * changes for it.
 *
 * Trust model: the manifest is read only at the base revision, through the
 * same reader as PAN-6512's `.pan/scenarios.json` (`readBaseRevisionBlob` in
 * `factory-cases-load.ts`), never from the working tree, so a candidate branch
 * cannot change the workflow its own plan is checked against.
 *
 * Stricter wins, per field: stages are a union along the `extends` chain (a
 * child can only add stages); `implement`, `review` and `test` are appended
 * to every workflow and no definition can declare, remove or alter them;
 * approvals are a union; each budget field is the minimum over the chain and
 * the project policy; required scenarios are a union. So neither a template
 * nor a candidate branch can weaken review, raise a limit or drop a scenario.
 *
 * Workflow digest: `"sha256:" + hex(sha256(canonicalJson(chain)))`, where
 * `chain` is the array of raw definitions from the root of the `extends`
 * chain to the pinned workflow, each exactly as parsed (built-ins: the frozen
 * code constant). `canonicalJson` is PAN-6512's function in `factory-cases.ts`.
 *
 * Pin: `plan.metadata.workflow`, `{ id, version }` written by the planner
 * (plus `owner` when the workflow requires one). Finalize stamps `digest` and
 * `resolved` (the snapshot: the effective workflow without its digest, with
 * no commit or time in it). Everything after finalize reads the snapshot and
 * never re-resolves.
 *
 * This module is pure: no file or process I/O. The git reads live in
 * `factory-recipes-load.ts`.
 */

import { createHash } from 'node:crypto';
import { isOperatorStartedBy } from '../agents/provenance.js';
import { canonicalJson, collectScenarioRefs, isDeferredOrCancelledItem, SCENARIO_ID_PATTERN } from './factory-cases.js';
import type { QualityIssue } from './quality-lint.js';
import type { XBriefDocument } from './types.js';

export const WORKFLOW_MANIFEST_PATH = '.pan/workflows.json';
export const BUILTIN_WORKFLOW_IDS = ['fix', 'feature', 'upgrade', 'migration', 'incident'] as const;
export const MANDATORY_STAGE_IDS = ['implement', 'review', 'test'] as const;

/** Stage IDs no manifest stage may use: the mandatory pipeline stages and the work-start approval. */
const RESERVED_STAGE_IDS: readonly string[] = [...MANDATORY_STAGE_IDS, 'work-start'];
const MANDATORY_STAGE_TITLES: Readonly<Record<(typeof MANDATORY_STAGE_IDS)[number], string>> = {
  implement: 'Implement',
  review: 'Review',
  test: 'Test',
};
export const WORKFLOW_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

export interface WorkflowBudget { max_usd?: number; max_minutes?: number; max_retries?: number }
export interface WorkflowStageDefinition { id: string; title: string; after?: string[]; approval?: 'operator' }
export interface WorkflowDefinition {
  id: string;
  version: number;
  title: string;
  extends?: { id: string; version: number };
  stages?: WorkflowStageDefinition[];
  budget?: WorkflowBudget;
  scenarios?: string[];
  requires_owner?: boolean;
}
export interface WorkflowPolicy { budget?: WorkflowBudget; required_scenarios?: string[]; operator_start?: boolean }
export interface ProjectWorkflows { policy: WorkflowPolicy; workflows: readonly { definition: WorkflowDefinition; raw: unknown }[] }

export interface EffectiveStage {
  id: string;
  title: string;
  kind: 'plan-item' | 'pipeline';
  after: readonly string[];
  approval: 'operator' | null;
  mandatory: boolean;
}

export interface EffectiveWorkflow {
  id: string;
  version: number;
  title: string;
  source: 'builtin' | 'project';
  digest: string;
  stages: readonly EffectiveStage[];
  approvals: readonly { stage: string; by: 'operator' }[];
  operatorStartRequired: boolean;
  requiresOwner: boolean;
  budget: Readonly<WorkflowBudget>;
  requiredScenarios: readonly string[];
}

export type WorkflowRefusalReason = 'unknown-workflow' | 'unknown-version' | 'cycle' | 'unknown-stage-ref' | 'stage-redeclared';
export type WorkflowResolution =
  | { status: 'resolved'; workflow: EffectiveWorkflow }
  | { status: 'refused'; reason: WorkflowRefusalReason; detail: string };

export type TrustedWorkflowManifestResult =
  | { status: 'absent'; baseRef: string; baseCommit: string }
  | { status: 'unavailable'; reason: string; detail: string }
  | { status: 'invalid'; baseRef: string; baseCommit: string; errors: string[] }
  | { status: 'loaded'; baseRef: string; baseCommit: string; project: ProjectWorkflows };

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/** PAN-6516 D-7: the five built-ins, version 1, frozen. Editing one in place changes its digest and fails CI. */
export const BUILTIN_WORKFLOWS: readonly WorkflowDefinition[] = deepFreeze([
  { id: 'fix', version: 1, title: 'Fix', stages: [{ id: 'reproduce', title: 'Reproduce the problem' }] },
  { id: 'feature', version: 1, title: 'Feature', stages: [{ id: 'design', title: 'Design', approval: 'operator' }] },
  { id: 'upgrade', version: 1, title: 'Upgrade', stages: [{ id: 'compatibility', title: 'Check compatibility' }] },
  {
    id: 'migration',
    version: 1,
    title: 'Migration',
    stages: [
      { id: 'recovery-plan', title: 'Write the recovery plan' },
      { id: 'rehearsal', title: 'Rehearse the migration', after: ['recovery-plan'] },
    ],
  },
  { id: 'incident', version: 1, title: 'Incident', stages: [{ id: 'triage', title: 'Triage' }], requires_owner: true },
]);

export const EMPTY_PROJECT_WORKFLOWS: ProjectWorkflows = deepFreeze({ policy: {}, workflows: [] });

interface SourcedDefinition { definition: WorkflowDefinition; raw: unknown; source: 'builtin' | 'project' }

function allDefinitions(project: ProjectWorkflows): SourcedDefinition[] {
  return [
    ...BUILTIN_WORKFLOWS.map((definition) => ({ definition, raw: definition, source: 'builtin' as const })),
    ...project.workflows.map(({ definition, raw }) => ({ definition, raw, source: 'project' as const })),
  ];
}

/** Every version of `id` that the built-ins and the project define, ascending. */
export function workflowVersions(project: ProjectWorkflows, id: string): number[] {
  return allDefinitions(project)
    .filter(({ definition }) => definition.id === id)
    .map(({ definition }) => definition.version)
    .sort((a, b) => a - b);
}

function refused(reason: WorkflowRefusalReason, detail: string): WorkflowResolution {
  return { status: 'refused', reason, detail };
}

function ref(id: string, version: number): string {
  return `${JSON.stringify(id)}@${version}`;
}

function lookup(definitions: SourcedDefinition[], id: string, version: number): SourcedDefinition | WorkflowResolution {
  const sameId = definitions.filter(({ definition }) => definition.id === id);
  if (sameId.length === 0) return refused('unknown-workflow', `no workflow ${ref(id, version)} is defined`);
  const match = sameId.find(({ definition }) => definition.version === version);
  if (!match) {
    const versions = sameId.map(({ definition }) => definition.version).sort((a, b) => a - b).join(', ');
    return refused('unknown-version', `workflow ${JSON.stringify(id)} has no version ${version} (available versions: ${versions})`);
  }
  return match;
}

/** The `extends` chain, root first, or a refusal (unknown parent, revisited workflow). */
function resolveChain(definitions: SourcedDefinition[], id: string, version: number): SourcedDefinition[] | WorkflowResolution {
  const chain: SourcedDefinition[] = [];
  const visited = new Set<string>();
  let next: { id: string; version: number } | undefined = { id, version };
  while (next) {
    const key = `${next.id}@${next.version}`;
    if (visited.has(key)) return refused('cycle', `the extends chain of ${ref(id, version)} has a cycle at ${ref(next.id, next.version)}`);
    visited.add(key);
    const found = lookup(definitions, next.id, next.version);
    if ('status' in found) return found;
    chain.unshift(found);
    next = found.definition.extends;
  }
  return chain;
}

/** Topological order of `after`, ties broken by declaration order; `null` when the graph has a cycle. */
function orderStages(stages: readonly WorkflowStageDefinition[]): WorkflowStageDefinition[] | null {
  const remaining = new Map(stages.map((stage) => [stage.id, new Set(stage.after ?? [])]));
  const ordered: WorkflowStageDefinition[] = [];
  while (ordered.length < stages.length) {
    const ready = stages.find((stage) => remaining.get(stage.id)?.size === 0 && !ordered.includes(stage));
    if (!ready) return null;
    ordered.push(ready);
    for (const pending of remaining.values()) pending.delete(ready.id);
  }
  return ordered;
}

function minBudget(budgets: readonly (WorkflowBudget | undefined)[]): WorkflowBudget {
  const result: WorkflowBudget = {};
  for (const field of ['max_usd', 'max_minutes', 'max_retries'] as const) {
    const values = budgets.map((budget) => budget?.[field]).filter((value): value is number => value !== undefined);
    if (values.length > 0) result[field] = Math.min(...values);
  }
  return result;
}

/**
 * The contract: project policy × template × revision → immutable
 * (deep-frozen) stage list. Refuses an unknown workflow or version, an
 * `extends` or `after` cycle, an `after` naming a stage outside the chain and
 * a stage declared twice (or using a reserved ID) in one chain.
 */
export function resolveWorkflow(project: ProjectWorkflows, id: string, version: number): WorkflowResolution {
  const chain = resolveChain(allDefinitions(project), id, version);
  if (!Array.isArray(chain)) return chain;

  const declared: WorkflowStageDefinition[] = [];
  for (const { definition } of chain) {
    for (const stage of definition.stages ?? []) {
      if (RESERVED_STAGE_IDS.includes(stage.id)) {
        return refused('stage-redeclared', `stage ${JSON.stringify(stage.id)} in the chain of ${ref(id, version)} redeclares a reserved stage`);
      }
      if (declared.some((other) => other.id === stage.id)) {
        return refused('stage-redeclared', `stage ${JSON.stringify(stage.id)} is declared twice in the chain of ${ref(id, version)}`);
      }
      declared.push(stage);
    }
  }
  for (const stage of declared) {
    const missing = (stage.after ?? []).find((after) => !declared.some((other) => other.id === after));
    if (missing !== undefined) {
      return refused('unknown-stage-ref', `stage ${JSON.stringify(stage.id)} runs after ${JSON.stringify(missing)}, which is not a stage of ${ref(id, version)}`);
    }
  }
  const ordered = orderStages(declared);
  if (!ordered) return refused('cycle', `the stage order of ${ref(id, version)} has a cycle`);

  const planStages: EffectiveStage[] = ordered.map((stage) => ({
    id: stage.id,
    title: stage.title,
    kind: 'plan-item',
    after: [...(stage.after ?? [])],
    approval: stage.approval === 'operator' ? 'operator' : null,
    mandatory: false,
  }));
  const pipelineAfter = [planStages.map((stage) => stage.id), ['implement'], ['review']];
  const pipelineStages: EffectiveStage[] = MANDATORY_STAGE_IDS.map((stageId, index) => ({
    id: stageId,
    title: MANDATORY_STAGE_TITLES[stageId],
    kind: 'pipeline',
    after: pipelineAfter[index],
    approval: null,
    mandatory: true,
  }));

  const approvals: { stage: string; by: 'operator' }[] = planStages
    .filter((stage) => stage.approval === 'operator')
    .map((stage) => ({ stage: stage.id, by: 'operator' }));
  if (project.policy.operator_start === true) approvals.push({ stage: 'work-start', by: 'operator' });

  const definitions = chain.map(({ definition }) => definition);
  const leaf = chain[chain.length - 1];
  const scenarios = new Set([...definitions.flatMap((definition) => definition.scenarios ?? []), ...(project.policy.required_scenarios ?? [])]);
  return {
    status: 'resolved',
    workflow: deepFreeze({
      id: leaf.definition.id,
      version: leaf.definition.version,
      title: leaf.definition.title,
      source: leaf.source,
      digest: `sha256:${createHash('sha256').update(canonicalJson(chain.map(({ raw }) => raw))).digest('hex')}`,
      stages: [...planStages, ...pipelineStages],
      approvals,
      operatorStartRequired: approvals.length > 0,
      requiresOwner: definitions.some((definition) => definition.requires_owner === true),
      budget: minBudget([...definitions.map((definition) => definition.budget), project.policy.budget]),
      requiredScenarios: [...scenarios].sort(),
    }),
  };
}

// ---------------------------------------------------------------------------
// Manifest parsing. Error messages name entry positions, allowed keys and
// validated IDs only, never untrusted manifest text.
// ---------------------------------------------------------------------------

const WORKFLOW_KEYS = ['id', 'version', 'title', 'extends', 'stages', 'budget', 'scenarios', 'requires_owner'];
const STAGE_KEYS = ['id', 'title', 'after', 'approval'];
const BUDGET_KEYS = ['max_usd', 'max_minutes', 'max_retries'];
const POLICY_KEYS = ['budget', 'required_scenarios', 'operator_start'];
const EXTENDS_KEYS = ['id', 'version'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function checkKeys(raw: Record<string, unknown>, allowed: readonly string[], where: string, errors: string[]): void {
  if (Object.keys(raw).some((key) => !allowed.includes(key))) {
    errors.push(`${where} has an unknown key (allowed: ${allowed.join(', ')})`);
  }
}

function parseBudget(raw: unknown, where: string, errors: string[]): WorkflowBudget | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    errors.push(`${where} must be an object`);
    return undefined;
  }
  checkKeys(raw, BUDGET_KEYS, where, errors);
  const budget: WorkflowBudget = {};
  const { max_usd: maxUsd, max_minutes: maxMinutes, max_retries: maxRetries } = raw;
  if (maxUsd !== undefined) {
    if (typeof maxUsd === 'number' && Number.isFinite(maxUsd) && maxUsd > 0) budget.max_usd = maxUsd;
    else errors.push(`${where}.max_usd must be a finite number greater than 0`);
  }
  if (maxMinutes !== undefined) {
    if (isPositiveInteger(maxMinutes)) budget.max_minutes = maxMinutes;
    else errors.push(`${where}.max_minutes must be an integer greater than 0`);
  }
  if (maxRetries !== undefined) {
    if (typeof maxRetries === 'number' && Number.isInteger(maxRetries) && maxRetries >= 0) budget.max_retries = maxRetries;
    else errors.push(`${where}.max_retries must be an integer of at least 0`);
  }
  return budget;
}

function parseScenarioIds(raw: unknown, where: string, errors: string[]): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((id) => typeof id !== 'string' || !SCENARIO_ID_PATTERN.test(id))) {
    errors.push(`${where} must be an array of scenario IDs matching ${SCENARIO_ID_PATTERN.source}`);
    return undefined;
  }
  return [...raw] as string[];
}

function parseStage(raw: unknown, where: string, errors: string[]): WorkflowStageDefinition | null {
  if (!isRecord(raw)) {
    errors.push(`${where} is not an object`);
    return null;
  }
  const before = errors.length;
  checkKeys(raw, STAGE_KEYS, where, errors);
  const { id, title, after, approval } = raw;
  if (typeof id !== 'string' || !WORKFLOW_ID_PATTERN.test(id)) {
    errors.push(`${where}.id is missing or does not match ${WORKFLOW_ID_PATTERN.source}`);
  } else if (RESERVED_STAGE_IDS.includes(id)) {
    errors.push(`${where}.id ${JSON.stringify(id)} is reserved (${RESERVED_STAGE_IDS.join(', ')})`);
  }
  if (!isNonEmptyString(title)) errors.push(`${where}.title must be a non-empty string`);
  if (after !== undefined && (!Array.isArray(after) || after.some((stageId) => typeof stageId !== 'string' || !WORKFLOW_ID_PATTERN.test(stageId)))) {
    errors.push(`${where}.after must be an array of stage IDs`);
  }
  if (approval !== undefined && approval !== 'operator') errors.push(`${where}.approval may only be "operator"`);
  if (errors.length > before) return null;
  const stage: WorkflowStageDefinition = { id: id as string, title: title as string };
  if (after !== undefined) stage.after = [...(after as string[])];
  if (approval === 'operator') stage.approval = 'operator';
  return stage;
}

function parseWorkflow(raw: unknown, where: string, errors: string[]): WorkflowDefinition | null {
  if (!isRecord(raw)) {
    errors.push(`${where} is not an object`);
    return null;
  }
  const before = errors.length;
  checkKeys(raw, WORKFLOW_KEYS, where, errors);
  const { id, version, title } = raw;
  if (typeof id !== 'string' || !WORKFLOW_ID_PATTERN.test(id)) {
    errors.push(`${where}.id is missing or does not match ${WORKFLOW_ID_PATTERN.source}`);
  } else if ((BUILTIN_WORKFLOW_IDS as readonly string[]).includes(id)) {
    errors.push(`${where}.id ${JSON.stringify(id)} is a built-in workflow ID`);
  }
  if (!isPositiveInteger(version)) errors.push(`${where}.version must be an integer of at least 1`);
  if (!isNonEmptyString(title)) errors.push(`${where}.title must be a non-empty string`);
  let parent: WorkflowDefinition['extends'];
  if (raw.extends !== undefined) {
    const ext = raw.extends;
    if (!isRecord(ext)) errors.push(`${where}.extends must be an object`);
    else {
      checkKeys(ext, EXTENDS_KEYS, `${where}.extends`, errors);
      if (typeof ext.id !== 'string' || !WORKFLOW_ID_PATTERN.test(ext.id) || !isPositiveInteger(ext.version)) {
        errors.push(`${where}.extends must name a workflow id and an integer version of at least 1`);
      } else parent = { id: ext.id, version: ext.version };
    }
  }
  let stages: WorkflowStageDefinition[] | undefined;
  if (raw.stages !== undefined) {
    if (!Array.isArray(raw.stages)) errors.push(`${where}.stages must be an array`);
    else stages = raw.stages.map((stage, index) => parseStage(stage, `${where}.stages[${index}]`, errors)).filter((stage) => stage !== null);
  }
  const budget = parseBudget(raw.budget, `${where}.budget`, errors);
  const scenarios = parseScenarioIds(raw.scenarios, `${where}.scenarios`, errors);
  if (raw.requires_owner !== undefined && typeof raw.requires_owner !== 'boolean') errors.push(`${where}.requires_owner must be a boolean`);
  if (errors.length > before) return null;
  const definition: WorkflowDefinition = { id: id as string, version: version as number, title: title as string };
  if (parent) definition.extends = parent;
  if (stages) definition.stages = stages;
  if (budget) definition.budget = budget;
  if (scenarios) definition.scenarios = scenarios;
  if (raw.requires_owner === true || raw.requires_owner === false) definition.requires_owner = raw.requires_owner;
  return definition;
}

function parsePolicy(raw: unknown, errors: string[]): WorkflowPolicy {
  if (raw === undefined) return {};
  if (!isRecord(raw)) {
    errors.push('policy must be an object');
    return {};
  }
  checkKeys(raw, POLICY_KEYS, 'policy', errors);
  const policy: WorkflowPolicy = {};
  const budget = parseBudget(raw.budget, 'policy.budget', errors);
  if (budget) policy.budget = budget;
  const requiredScenarios = parseScenarioIds(raw.required_scenarios, 'policy.required_scenarios', errors);
  if (requiredScenarios) policy.required_scenarios = requiredScenarios;
  if (raw.operator_start !== undefined) {
    if (typeof raw.operator_start === 'boolean') policy.operator_start = raw.operator_start;
    else errors.push('policy.operator_start must be a boolean');
  }
  return policy;
}

/**
 * Parses `.pan/workflows.json` text. Any problem (invalid JSON, `version`
 * other than 1, an unknown key on a workflow, stage, budget or policy, a
 * reserved or built-in ID, a duplicate `(id, version)`, or a workflow that
 * `resolveWorkflow` refuses) makes the whole manifest invalid. Unknown
 * top-level keys are ignored. The result is deep-frozen.
 */
export function parseWorkflowManifest(raw: string): { ok: true; project: ProjectWorkflows } | { ok: false; errors: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, errors: ['manifest is not valid JSON'] };
  }
  if (!isRecord(parsed)) return { ok: false, errors: ['manifest must be a JSON object'] };
  const errors: string[] = [];
  if (parsed.version !== 1) errors.push('manifest version must be the number 1');
  const policy = parsePolicy(parsed.policy, errors);
  const workflows: { definition: WorkflowDefinition; raw: unknown }[] = [];
  if (parsed.workflows !== undefined && !Array.isArray(parsed.workflows)) errors.push('manifest workflows must be an array');
  const rawWorkflows: unknown[] = Array.isArray(parsed.workflows) ? parsed.workflows : [];
  rawWorkflows.forEach((rawWorkflow, index) => {
    const definition = parseWorkflow(rawWorkflow, `workflows[${index}]`, errors);
    if (!definition) return;
    if (workflows.some((other) => other.definition.id === definition.id && other.definition.version === definition.version)) {
      errors.push(`duplicate workflow ${ref(definition.id, definition.version)} at workflows[${index}]`);
      return;
    }
    workflows.push({ definition, raw: rawWorkflow });
  });
  if (errors.length > 0) return { ok: false, errors };
  const project: ProjectWorkflows = deepFreeze({ policy, workflows });
  workflows.forEach(({ definition }, index) => {
    const resolution = resolveWorkflow(project, definition.id, definition.version);
    if (resolution.status === 'refused') errors.push(`workflows[${index}] ${ref(definition.id, definition.version)} is refused: ${resolution.reason}: ${resolution.detail}`);
  });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, project };
}

// ---------------------------------------------------------------------------
// The pin in a plan: read, lint and stamp.
// ---------------------------------------------------------------------------

/** The resolved snapshot stamped on a pin: the effective workflow without its digest. No commit or time. */
export type PinnedWorkflowSnapshot = Omit<EffectiveWorkflow, 'digest'>;
/**
 * `digest` and `resolved` are as found in the plan: finalize compares them
 * with a fresh resolution before it trusts them (D-3), and after finalize the
 * plan-integrity gate protects them.
 */
export interface WorkflowPin { id: string; version: number; owner?: string; digest?: string; resolved?: PinnedWorkflowSnapshot }
export type WorkflowPinRead = { status: 'none' } | { status: 'invalid'; detail: string } | { status: 'pinned'; pin: WorkflowPin };

const OWNER_MAX_LENGTH = 128;
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/**
 * Reads `plan.metadata.workflow`. `none` when absent; `invalid` when it is not
 * an object, `id` fails the workflow-ID pattern, `version` is not an integer
 * of at least 1, or `owner` is present and is not a string of 1-128
 * characters without control characters. Never throws.
 *
 * PAN-6517 reads the declared budget through this function:
 * `readWorkflowPin(doc)` → `pinned` → `pin.resolved.budget`.
 */
export function readWorkflowPin(doc: XBriefDocument): WorkflowPinRead {
  const raw = doc.plan.metadata?.workflow;
  if (raw === undefined) return { status: 'none' };
  if (!isRecord(raw)) return { status: 'invalid', detail: 'plan.metadata.workflow must be an object' };
  const { id, version, owner, digest, resolved } = raw;
  if (typeof id !== 'string' || !WORKFLOW_ID_PATTERN.test(id)) {
    return { status: 'invalid', detail: `plan.metadata.workflow.id must match ${WORKFLOW_ID_PATTERN.source}` };
  }
  if (!isPositiveInteger(version)) return { status: 'invalid', detail: 'plan.metadata.workflow.version must be an integer of at least 1' };
  if (owner !== undefined && (typeof owner !== 'string' || owner.length < 1 || owner.length > OWNER_MAX_LENGTH || CONTROL_CHARACTERS.test(owner))) {
    return { status: 'invalid', detail: `plan.metadata.workflow.owner must be a string of 1-${OWNER_MAX_LENGTH} characters without control characters` };
  }
  const pin: WorkflowPin = { id, version };
  if (owner !== undefined) pin.owner = owner;
  // A non-string digest can never equal a digest, so finalize reports workflow-changed and the planner deletes it.
  if (digest !== undefined) pin.digest = typeof digest === 'string' ? digest : '<non-string>';
  if (resolved !== undefined) pin.resolved = resolved as PinnedWorkflowSnapshot;
  return { status: 'pinned', pin };
}

/** The `digest` and `resolved` that finalize stamps for a resolved workflow. */
export function workflowStamp(workflow: EffectiveWorkflow): { digest: string; resolved: PinnedWorkflowSnapshot } {
  const { digest, ...resolved } = workflow;
  return { digest, resolved };
}

/** A safe label for an untrusted `metadata.stage` value; never echoes arbitrary text. */
function describeStageValue(value: unknown): string {
  if (typeof value === 'string') return WORKFLOW_ID_PATTERN.test(value) ? JSON.stringify(value) : 'a value that is not a stage ID';
  return Array.isArray(value) ? '[array]' : `[${value === null ? 'null' : typeof value}]`;
}

/**
 * Plan-level rules for a pinned workflow (all `severity: 'error'`):
 * `workflow-stage-missing` (a plan-item stage has no active item with that
 * `metadata.stage`), `workflow-stage-unknown` (an active item names a stage
 * that is not a plan-item stage of the workflow), `workflow-owner-missing`
 * and `workflow-scenario-missing` (a required scenario is not the
 * `metadata.scenario` of any active acceptance criterion).
 */
export function lintPlanWorkflow(doc: XBriefDocument, workflow: EffectiveWorkflow, pin: WorkflowPin): QualityIssue[] {
  const issues: QualityIssue[] = [];
  const label = `${workflow.id}@${workflow.version}`;
  const planStages = workflow.stages.filter((stage) => stage.kind === 'plan-item');
  const activeItems = (doc.plan.items ?? []).filter((item) => !isDeferredOrCancelledItem(item));
  for (const stage of planStages) {
    if (activeItems.some((item) => item.metadata?.stage === stage.id)) continue;
    issues.push({
      itemId: null,
      rule: 'workflow-stage-missing',
      message: `workflow ${label} needs an active item with metadata.stage "${stage.id}" (${stage.title})`,
      severity: 'error',
    });
  }
  const allowed = planStages.map((stage) => stage.id);
  for (const item of activeItems) {
    const stage = item.metadata?.stage;
    if (stage === undefined || (typeof stage === 'string' && allowed.includes(stage))) continue;
    issues.push({
      itemId: item.id,
      rule: 'workflow-stage-unknown',
      message: `metadata.stage ${describeStageValue(stage)} is not a plan-item stage of workflow ${label} (allowed: ${allowed.join(', ') || 'none'})`,
      severity: 'error',
    });
  }
  if (workflow.requiresOwner && (pin.owner === undefined || pin.owner.trim() === '')) {
    issues.push({
      itemId: null,
      rule: 'workflow-owner-missing',
      message: `workflow ${label} requires an owner: set plan.metadata.workflow.owner`,
      severity: 'error',
    });
  }
  const covered = new Set(collectScenarioRefs(doc).filter(({ ref: scenarioRef }) => scenarioRef.valid).map(({ ref: scenarioRef }) => scenarioRef.id));
  for (const scenario of workflow.requiredScenarios) {
    if (covered.has(scenario)) continue;
    issues.push({
      itemId: null,
      rule: 'workflow-scenario-missing',
      message: `workflow ${label} requires scenario "${scenario}": give an active acceptance criterion metadata.scenario "${scenario}"`,
      severity: 'error',
    });
  }
  return issues;
}

/** A deep copy of `doc` whose pin carries `digest` and `resolved`; `id`, `version` and `owner` are kept. Never mutates `doc`. */
export function applyWorkflowPin(doc: XBriefDocument, stamp: { digest: string; resolved: PinnedWorkflowSnapshot }): XBriefDocument {
  const copy = structuredClone(doc);
  const pin = copy.plan.metadata?.workflow;
  if (!isRecord(pin)) return copy;
  pin.digest = stamp.digest;
  pin.resolved = structuredClone(stamp.resolved);
  return copy;
}

// ---------------------------------------------------------------------------
// Work-start approval (D-12): the existing human hold, enforced per plan.
// ---------------------------------------------------------------------------

/** The HTTP 403 body of a refused work start, and the `WorkflowApprovalRequiredError` payload. */
export interface WorkflowStartRefusal {
  success: false;
  code: 'workflow-approval-required';
  workflowApprovalRequired: true;
  workflow: string;
  approvals: string[];
  error: string;
  hint: string;
}

/** The snapshot's approval stages when `operatorStartRequired` and `approvals` are well formed; otherwise null (fail closed). */
function snapshotApprovals(resolved: unknown): { required: boolean; stages: string[] } | null {
  if (!isRecord(resolved) || typeof resolved.operatorStartRequired !== 'boolean' || !Array.isArray(resolved.approvals)) return null;
  const stages: string[] = [];
  for (const approval of resolved.approvals) {
    if (!isRecord(approval) || typeof approval.stage !== 'string' || !WORKFLOW_ID_PATTERN.test(approval.stage)) return null;
    stages.push(approval.stage);
  }
  return { required: resolved.operatorStartRequired, stages };
}

/**
 * Decides whether a work start may proceed. Allowed when the plan has no pin,
 * the stamped snapshot says `operatorStartRequired: false`, `startedBy` is an
 * operator, or `priorStartedBy` (the existing agent's provenance) is one, so
 * a resume of an operator-approved start passes. A pin that cannot be read,
 * or whose snapshot is missing or malformed, needs an operator (fail closed).
 * Tracker labels are never consulted: the approval is an operator start.
 */
export function workflowStartRefusal(doc: XBriefDocument, ctx: { issueId: string; startedBy: string; priorStartedBy?: string }): WorkflowStartRefusal | null {
  const read = readWorkflowPin(doc);
  if (read.status === 'none') return null;
  if (isOperatorStartedBy(ctx.startedBy) || (ctx.priorStartedBy !== undefined && isOperatorStartedBy(ctx.priorStartedBy))) return null;
  const workflow = read.status === 'pinned' ? `${read.pin.id}@${read.pin.version}` : 'unreadable';
  const approvals = read.status === 'pinned' ? snapshotApprovals(read.pin.resolved) : null;
  if (approvals && !approvals.required) return null;
  const reason = approvals
    ? `workflow ${workflow} requires operator approval of ${approvals.stages.join(', ')}.`
    : `the workflow snapshot of ${workflow === 'unreadable' ? 'this plan' : workflow} could not be read, so an operator must start it.`;
  return {
    success: false,
    code: 'workflow-approval-required',
    workflowApprovalRequired: true,
    workflow,
    approvals: approvals?.stages ?? [],
    error: `${ctx.issueId} needs an operator before work starts: ${reason}`,
    hint: `Review the plan, then start it yourself: Start in the dashboard, or pan start ${ctx.issueId}.`,
  };
}

/** Plan-item stage IDs of a stamped snapshot, or null when the snapshot is missing or malformed. */
function snapshotPlanStages(resolved: unknown): string[] | null {
  if (!isRecord(resolved) || !Array.isArray(resolved.stages)) return null;
  const ids: string[] = [];
  for (const stage of resolved.stages) {
    if (!isRecord(stage) || typeof stage.id !== 'string') return null;
    if (stage.kind === 'plan-item') ids.push(stage.id);
  }
  return ids;
}

/**
 * The workflow stage a top-level item carries out, for the `pan task cancel`
 * guard (D-13): the item's `metadata.stage` when it is a plan-item stage of
 * the pin's snapshot, or (pin without a readable snapshot) any non-empty
 * `metadata.stage`. Null for a plan without a pin and for any other item.
 */
export function workflowStageOfItem(doc: XBriefDocument, itemId: string): string | null {
  const read = readWorkflowPin(doc);
  if (read.status === 'none') return null;
  const stage = (doc.plan.items ?? []).find((item) => item.id === itemId)?.metadata?.stage;
  if (typeof stage !== 'string' || stage === '') return null;
  const planStages = read.status === 'pinned' ? snapshotPlanStages(read.pin.resolved) : null;
  if (planStages === null) return stage;
  return planStages.includes(stage) ? stage : null;
}
