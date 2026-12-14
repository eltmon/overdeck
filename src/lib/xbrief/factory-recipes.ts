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
 * This module is pure: no file or process I/O. The git reads live in
 * `factory-recipes-load.ts`.
 */

import { createHash } from 'node:crypto';
import { canonicalJson, SCENARIO_ID_PATTERN } from './factory-cases.js';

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
