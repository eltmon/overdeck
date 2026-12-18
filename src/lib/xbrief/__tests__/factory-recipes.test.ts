import { describe, expect, it } from 'vitest';
import {
  applyWorkflowPin,
  BUILTIN_WORKFLOWS,
  EMPTY_PROJECT_WORKFLOWS,
  lintPlanWorkflow,
  parseWorkflowManifest,
  readWorkflowPin,
  resolveWorkflow,
  workflowStamp,
  workflowStageOfItem,
  workflowStartRefusal,
  workflowVersions,
  type EffectiveWorkflow,
  type ProjectWorkflows,
} from '../factory-recipes.js';
import { checkPlanFactoryPolicy, checkPlanWorkflow } from '../factory-recipes-load.js';
import type { ScenarioCheckDeps, ScenarioGit } from '../factory-cases-load.js';
import type { XBriefDocument, XBriefItem } from '../types.js';

/** Frozen digests of the shipped built-ins: editing a shipped version in place fails here. */
const BUILTIN_DIGESTS: Record<string, string> = {
  fix: 'sha256:c1e3568985c00c6e67e0007cb93b2ec8359dfcd4cff236fb6837c0ef887db917',
  feature: 'sha256:b69df02addca831032aa6c9de099a9539a8561d32e57d51aa423b69331cc9c24',
  upgrade: 'sha256:ba2fcc66e3f7f8c32779991dabd12b1fd6f54ec6b5e7a7a719982489f8334fcb',
  migration: 'sha256:c5dc792fe14346d4c8c0e53c3c837f1c1f2a5da36be7fe913c8c5f77b03eed45',
  incident: 'sha256:f8d48e0924c8c792a2edadfb27efa16182eebc1ed233fcd5cfa51be82f494c50',
};

function resolved(project: ProjectWorkflows, id: string, version: number): EffectiveWorkflow {
  const resolution = resolveWorkflow(project, id, version);
  if (resolution.status !== 'resolved') throw new Error(`expected ${id}@${version} to resolve: ${resolution.reason} ${resolution.detail}`);
  return resolution.workflow;
}

function project(manifest: unknown): ProjectWorkflows {
  const parsed = parseWorkflowManifest(JSON.stringify(manifest));
  if (!parsed.ok) throw new Error(`expected a valid manifest: ${parsed.errors.join('; ')}`);
  return parsed.project;
}

function manifestErrors(manifest: unknown): string[] {
  const parsed = parseWorkflowManifest(JSON.stringify(manifest));
  if (parsed.ok) throw new Error('expected an invalid manifest');
  return parsed.errors;
}

const hotfix = (extra: Record<string, unknown> = {}) => ({
  id: 'hotfix',
  version: 1,
  title: 'Hotfix',
  extends: { id: 'fix', version: 1 },
  ...extra,
});

describe('recipes applies the configured behavior', () => {
  it('resolves the five built-ins to their stages, approvals, owner rule and frozen digests', () => {
    const stageIds = (workflow: EffectiveWorkflow) => workflow.stages.map((stage) => stage.id);
    const fix = resolved(EMPTY_PROJECT_WORKFLOWS, 'fix', 1);
    const feature = resolved(EMPTY_PROJECT_WORKFLOWS, 'feature', 1);
    const upgrade = resolved(EMPTY_PROJECT_WORKFLOWS, 'upgrade', 1);
    const migration = resolved(EMPTY_PROJECT_WORKFLOWS, 'migration', 1);
    const incident = resolved(EMPTY_PROJECT_WORKFLOWS, 'incident', 1);

    expect(stageIds(fix)).toEqual(['reproduce', 'implement', 'review', 'test']);
    expect(stageIds(feature)).toEqual(['design', 'implement', 'review', 'test']);
    expect(stageIds(upgrade)).toEqual(['compatibility', 'implement', 'review', 'test']);
    expect(stageIds(migration)).toEqual(['recovery-plan', 'rehearsal', 'implement', 'review', 'test']);
    expect(stageIds(incident)).toEqual(['triage', 'implement', 'review', 'test']);

    expect(feature.approvals).toEqual([{ stage: 'design', by: 'operator' }]);
    expect(feature.operatorStartRequired).toBe(true);
    for (const workflow of [fix, upgrade, migration, incident]) {
      expect(workflow.approvals).toEqual([]);
      expect(workflow.operatorStartRequired).toBe(false);
    }
    expect(incident.requiresOwner).toBe(true);
    for (const workflow of [fix, feature, upgrade, migration]) expect(workflow.requiresOwner).toBe(false);

    for (const workflow of [fix, feature, upgrade, migration, incident]) {
      expect(workflow.source).toBe('builtin');
      expect(workflow.budget).toEqual({});
      expect(workflow.requiredScenarios).toEqual([]);
      expect(workflow.digest).toBe(BUILTIN_DIGESTS[workflow.id]);
    }
    expect(BUILTIN_WORKFLOWS.map((definition) => definition.id)).toEqual(Object.keys(BUILTIN_DIGESTS));
  });

  it('appends the mandatory pipeline stages after every plan-item stage', () => {
    const migration = resolved(EMPTY_PROJECT_WORKFLOWS, 'migration', 1);
    expect(migration.stages).toEqual([
      { id: 'recovery-plan', title: 'Write the recovery plan', kind: 'plan-item', after: [], approval: null, mandatory: false },
      { id: 'rehearsal', title: 'Rehearse the migration', kind: 'plan-item', after: ['recovery-plan'], approval: null, mandatory: false },
      { id: 'implement', title: 'Implement', kind: 'pipeline', after: ['recovery-plan', 'rehearsal'], approval: null, mandatory: true },
      { id: 'review', title: 'Review', kind: 'pipeline', after: ['implement'], approval: null, mandatory: true },
      { id: 'test', title: 'Test', kind: 'pipeline', after: ['review'], approval: null, mandatory: true },
    ]);
  });

  it('orders plan-item stages topologically, ties broken by declaration order, root definition first', () => {
    const workflows = project({
      version: 1,
      workflows: [hotfix({ stages: [
        { id: 'sign-off', title: 'Sign off', after: ['risk-review'] },
        { id: 'risk-review', title: 'Risk review', after: ['reproduce'], approval: 'operator' },
      ] })],
    });
    const workflow = resolved(workflows, 'hotfix', 1);
    expect(workflow.stages.map((stage) => stage.id)).toEqual(['reproduce', 'risk-review', 'sign-off', 'implement', 'review', 'test']);
    expect(workflow.approvals).toEqual([{ stage: 'risk-review', by: 'operator' }]);
    expect(workflow.source).toBe('project');
    expect(workflow.title).toBe('Hotfix');
  });

  it('refuses a manifest stage that redeclares a mandatory or reserved stage', () => {
    for (const reserved of ['review', 'test', 'implement', 'work-start']) {
      const errors = manifestErrors({ version: 1, workflows: [hotfix({ stages: [{ id: reserved, title: 'Skip it' }] })] });
      expect(errors.join('\n')).toContain('is reserved');
    }
  });

  it('refuses an unknown key on a workflow, stage, budget or policy', () => {
    expect(manifestErrors({ version: 1, workflows: [hotfix({ skip_review: true })] }).join('\n')).toContain('workflows[0] has an unknown key');
    expect(manifestErrors({ version: 1, workflows: [hotfix({ stages: [{ id: 'risk', title: 'Risk', optional: true }] })] }).join('\n'))
      .toContain('workflows[0].stages[0] has an unknown key');
    expect(manifestErrors({ version: 1, workflows: [hotfix({ budget: { max_usd: 5, unlimited: true } })] }).join('\n'))
      .toContain('workflows[0].budget has an unknown key');
    expect(manifestErrors({ version: 1, policy: { waive_review: true } }).join('\n')).toContain('policy has an unknown key');
  });

  it('refuses a project workflow that uses a built-in ID, and a duplicate (id, version)', () => {
    for (const id of ['fix', 'feature', 'upgrade', 'migration', 'incident']) {
      expect(manifestErrors({ version: 1, workflows: [{ id, version: 2, title: 'Mine' }] }).join('\n')).toContain('is a built-in workflow ID');
    }
    expect(manifestErrors({ version: 1, workflows: [hotfix(), hotfix()] }).join('\n')).toContain('duplicate workflow "hotfix"@1');
  });

  it('accepts an absent policy and workflows list, and ignores unknown top-level keys', () => {
    expect(project({ version: 1 })).toEqual({ policy: {}, workflows: [] });
    expect(project({ version: 1, comment: 'forward compatible' }).workflows).toEqual([]);
    expect(manifestErrors({ version: 2 })).toEqual(['manifest version must be the number 1']);
    expect(manifestErrors('not json' as unknown as object)).toEqual(['manifest must be a JSON object']);
  });

  it('takes the stricter budget per field: a template cannot override a policy limit', () => {
    const withPolicy = project({
      version: 1,
      policy: { budget: { max_usd: 25 } },
      workflows: [hotfix({ budget: { max_usd: 100 } })],
    });
    expect(resolved(withPolicy, 'hotfix', 1).budget).toEqual({ max_usd: 25 });
    expect(resolved(withPolicy, 'fix', 1).budget).toEqual({ max_usd: 25 });

    const chain = project({
      version: 1,
      workflows: [
        { id: 'parent', version: 1, title: 'Parent', budget: { max_minutes: 60, max_retries: 2 } },
        { id: 'child', version: 1, title: 'Child', extends: { id: 'parent', version: 1 }, budget: { max_minutes: 120, max_usd: 10 } },
      ],
    });
    expect(resolved(chain, 'child', 1).budget).toEqual({ max_usd: 10, max_minutes: 60, max_retries: 2 });
  });

  it('unions required scenarios from the chain and the policy, sorted and de-duplicated', () => {
    const workflows = project({
      version: 1,
      policy: { required_scenarios: ['checkout.guest-pays', 'login.sso'] },
      workflows: [
        { id: 'parent', version: 1, title: 'Parent', scenarios: ['checkout.refund', 'login.sso'] },
        { id: 'child', version: 1, title: 'Child', extends: { id: 'parent', version: 1 }, scenarios: ['account.delete'] },
      ],
    });
    expect(resolved(workflows, 'child', 1).requiredScenarios).toEqual(['account.delete', 'checkout.guest-pays', 'checkout.refund', 'login.sso']);
  });

  it('adds a work-start approval when the policy requires an operator start, and inherits the owner rule', () => {
    const workflows = project({
      version: 1,
      policy: { operator_start: true },
      workflows: [{ id: 'sev1', version: 1, title: 'Sev 1', extends: { id: 'incident', version: 1 } }],
    });
    const fix = resolved(workflows, 'fix', 1);
    expect(fix.approvals).toEqual([{ stage: 'work-start', by: 'operator' }]);
    expect(fix.operatorStartRequired).toBe(true);
    const sev1 = resolved(workflows, 'sev1', 1);
    expect(sev1.requiresOwner).toBe(true);
    expect(sev1.stages.map((stage) => stage.id)).toEqual(['triage', 'implement', 'review', 'test']);
  });

  it('refuses extends and after cycles, and an after naming a stage outside the chain', () => {
    const extendsLoop = manifestErrors({
      version: 1,
      workflows: [
        { id: 'a', version: 1, title: 'A', extends: { id: 'b', version: 1 } },
        { id: 'b', version: 1, title: 'B', extends: { id: 'a', version: 1 } },
      ],
    });
    expect(extendsLoop.join('\n')).toContain('cycle');

    const afterLoop = manifestErrors({
      version: 1,
      workflows: [hotfix({ stages: [
        { id: 'left', title: 'Left', after: ['right'] },
        { id: 'right', title: 'Right', after: ['left'] },
      ] })],
    });
    expect(afterLoop.join('\n')).toContain('cycle');

    const unknownRef = manifestErrors({ version: 1, workflows: [hotfix({ stages: [{ id: 'risk', title: 'Risk', after: ['implement'] }] })] });
    expect(unknownRef.join('\n')).toContain('unknown-stage-ref');

    const redeclared = manifestErrors({ version: 1, workflows: [hotfix({ stages: [{ id: 'reproduce', title: 'Again' }] })] });
    expect(redeclared.join('\n')).toContain('stage-redeclared');
  });

  it('refuses an unknown version or workflow, and lists the available versions', () => {
    expect(resolveWorkflow(EMPTY_PROJECT_WORKFLOWS, 'fix', 2)).toEqual({
      status: 'refused',
      reason: 'unknown-version',
      detail: 'workflow "fix" has no version 2 (available versions: 1)',
    });
    expect(resolveWorkflow(EMPTY_PROJECT_WORKFLOWS, 'hotfix', 1)).toMatchObject({ status: 'refused', reason: 'unknown-workflow' });
    expect(manifestErrors({ version: 1, workflows: [hotfix({ extends: { id: 'fix', version: 9 } })] }).join('\n')).toContain('unknown-version');

    const versions = project({ version: 1, workflows: [hotfix({ version: 3 }), hotfix()] });
    expect(workflowVersions(versions, 'hotfix')).toEqual([1, 3]);
    expect(workflowVersions(versions, 'fix')).toEqual([1]);
    expect(workflowVersions(versions, 'none')).toEqual([]);
  });

  it('keys the digest on the raw chain: a child changes its own digest, never its parent built-in', () => {
    const workflows = project({ version: 1, workflows: [hotfix()] });
    const edited = project({ version: 1, workflows: [hotfix({ title: 'Hotfix, edited' })] });
    expect(resolved(workflows, 'fix', 1).digest).toBe(BUILTIN_DIGESTS.fix);
    expect(resolved(workflows, 'hotfix', 1).digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(resolved(edited, 'hotfix', 1).digest).not.toBe(resolved(workflows, 'hotfix', 1).digest);
    const withPolicy = project({ version: 1, policy: { budget: { max_usd: 1 } }, workflows: [hotfix()] });
    expect(resolved(withPolicy, 'hotfix', 1).digest).toBe(resolved(workflows, 'hotfix', 1).digest);
  });

  it('returns a deep-frozen workflow that rejects assignment in strict mode', () => {
    const workflow = resolved(EMPTY_PROJECT_WORKFLOWS, 'migration', 1);
    expect(Object.isFrozen(workflow)).toBe(true);
    expect(Object.isFrozen(workflow.stages)).toBe(true);
    for (const stage of workflow.stages) {
      expect(Object.isFrozen(stage)).toBe(true);
      expect(Object.isFrozen(stage.after)).toBe(true);
    }
    expect(Object.isFrozen(workflow.budget)).toBe(true);
    expect(Object.isFrozen(workflow.approvals)).toBe(true);
    expect(() => { (workflow as { title: string }).title = 'Changed'; }).toThrow(TypeError);
    expect(() => { (workflow.stages as EffectiveWorkflow['stages'][number][]).pop(); }).toThrow(TypeError);
    expect(Object.isFrozen(BUILTIN_WORKFLOWS[0].stages)).toBe(true);
  });

  const planStage = (id: string, title: string, after: string[] = [], approval: 'operator' | null = null) =>
    ({ id, title, kind: 'plan-item', after, approval, mandatory: false });
  const pipeline = (planStageIds: string[]) => [
    { id: 'implement', title: 'Implement', kind: 'pipeline', after: planStageIds, approval: null, mandatory: true },
    { id: 'review', title: 'Review', kind: 'pipeline', after: ['implement'], approval: null, mandatory: true },
    { id: 'test', title: 'Test', kind: 'pipeline', after: ['review'], approval: null, mandatory: true },
  ];
  const snapshot = (id: string, title: string, stages: unknown[], extra: Record<string, unknown> = {}) => ({
    id,
    version: 1,
    title,
    source: 'builtin',
    stages,
    approvals: [],
    operatorStartRequired: false,
    requiresOwner: false,
    budget: {},
    requiredScenarios: [],
    ...extra,
  });
  const expectedSnapshots: Record<string, unknown> = {
    fix: snapshot('fix', 'Fix', [planStage('reproduce', 'Reproduce the problem'), ...pipeline(['reproduce'])]),
    feature: snapshot('feature', 'Feature', [planStage('design', 'Design', [], 'operator'), ...pipeline(['design'])], {
      approvals: [{ stage: 'design', by: 'operator' }],
      operatorStartRequired: true,
    }),
    upgrade: snapshot('upgrade', 'Upgrade', [planStage('compatibility', 'Check compatibility'), ...pipeline(['compatibility'])]),
    migration: snapshot('migration', 'Migration', [
      planStage('recovery-plan', 'Write the recovery plan'),
      planStage('rehearsal', 'Rehearse the migration', ['recovery-plan']),
      ...pipeline(['recovery-plan', 'rehearsal']),
    ]),
    incident: snapshot('incident', 'Incident', [planStage('triage', 'Triage'), ...pipeline(['triage'])], { requiresOwner: true }),
  };
  const stageItems: Record<string, string[]> = {
    fix: ['reproduce'],
    feature: ['design'],
    upgrade: ['compatibility'],
    migration: ['recovery-plan', 'rehearsal'],
    incident: ['triage'],
  };

  it('stamps a minimal plan for each of the five built-ins with the expected snapshot', async () => {
    for (const id of Object.keys(expectedSnapshots)) {
      const pin = id === 'incident' ? { id, version: 1, owner: '@oncall-payments' } : { id, version: 1 };
      const doc = plan(pin, [...stageItems[id].map((stage) => item(stage, { stage })), item('build')]);
      const fake = fakeGit(null);
      const result = await checkPlanWorkflow('/ws', doc, fake.deps);
      expect(result.issues).toEqual([]);
      expect(result.changed).toBe(true);
      const stamped = result.doc.plan.metadata?.workflow as Record<string, unknown>;
      expect(stamped.resolved).toEqual(expectedSnapshots[id]);
      expect(stamped.digest).toBe(BUILTIN_DIGESTS[id]);
      expect(stamped.id).toBe(id);
    }
  });

  it('resumes an old plan unchanged after a new version is added, and reports an in-place edit or a removed version', async () => {
    const hotfixV1 = hotfix({ stages: [{ id: 'risk-review', title: 'Risk review', after: ['reproduce'] }] });
    const manifestWith = (workflows: unknown[], policy: Record<string, unknown> = {}) => JSON.stringify({ version: 1, policy, workflows });
    const items = [item('repro', { stage: 'reproduce' }), item('risk', { stage: 'risk-review' })];
    const first = await checkPlanWorkflow('/ws', plan({ id: 'hotfix', version: 1 }, items), fakeGit(manifestWith([hotfixV1])).deps);
    expect(first.issues).toEqual([]);
    const finalized = first.doc;
    const pinBefore = structuredClone(finalized.plan.metadata?.workflow);

    const withV2 = await checkPlanWorkflow('/ws', finalized, fakeGit(manifestWith([hotfixV1, hotfix({ version: 2 })])).deps);
    expect(withV2.issues).toEqual([]);
    expect(withV2.changed).toBe(false);
    expect(withV2.doc).toBe(finalized);
    expect(withV2.doc.plan.metadata?.workflow).toEqual(pinBefore);

    const edited = await checkPlanWorkflow('/ws', finalized, fakeGit(manifestWith([{ ...hotfixV1, title: 'Hotfix (edited)' }])).deps);
    expect(edited.issues.map((issue) => issue.rule)).toEqual(['workflow-changed']);
    expect(edited.doc).toBe(finalized);

    const stricterPolicy = await checkPlanWorkflow('/ws', finalized, fakeGit(manifestWith([hotfixV1], { required_scenarios: ['checkout.refund'] })).deps);
    expect(stricterPolicy.issues.map((issue) => issue.rule)).toContain('workflow-changed');

    const removed = await checkPlanWorkflow('/ws', finalized, fakeGit(manifestWith([hotfix({ version: 2 })])).deps);
    expect(removed.issues).toEqual([{
      itemId: null,
      rule: 'workflow-unknown-version',
      message: 'workflow hotfix has no version 1; available versions: 2',
      severity: 'error',
    }]);
  });
});

function plan(workflow: unknown, items: XBriefItem[] = []): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.8' },
    plan: {
      id: 'pan-1',
      title: 'Plan',
      status: 'proposed',
      ...(workflow === undefined ? {} : { metadata: { workflow } }),
      items,
      edges: [],
    },
  } as unknown as XBriefDocument;
}

function item(id: string, metadata: Record<string, unknown> = {}, status = 'pending', criteria: Record<string, unknown>[] = []): XBriefItem {
  return { id, title: id, status, metadata, items: criteria } as unknown as XBriefItem;
}

describe('workflow pin: read, lint and stamp', () => {
  it('reads none, invalid or pinned', () => {
    expect(readWorkflowPin(plan(undefined))).toEqual({ status: 'none' });
    expect(readWorkflowPin(plan('fix@1'))).toMatchObject({ status: 'invalid' });
    expect(readWorkflowPin(plan({ id: 'fix' }))).toMatchObject({ status: 'invalid', detail: expect.stringContaining('version') });
    expect(readWorkflowPin(plan({ id: 'fix', version: 1.5 }))).toMatchObject({ status: 'invalid', detail: expect.stringContaining('version') });
    expect(readWorkflowPin(plan({ id: 'fix', version: '1' }))).toMatchObject({ status: 'invalid' });
    expect(readWorkflowPin(plan({ id: 'Fix!', version: 1 }))).toMatchObject({ status: 'invalid', detail: expect.stringContaining('id') });
    expect(readWorkflowPin(plan({ id: 'incident', version: 1, owner: '@oncall\nrm -rf' }))).toMatchObject({ status: 'invalid', detail: expect.stringContaining('owner') });
    expect(readWorkflowPin(plan({ id: 'incident', version: 1, owner: '' }))).toMatchObject({ status: 'invalid' });
    expect(readWorkflowPin(plan({ id: 'incident', version: 1, owner: '@oncall-payments' }))).toEqual({
      status: 'pinned',
      pin: { id: 'incident', version: 1, owner: '@oncall-payments' },
    });
    expect(readWorkflowPin(plan({ id: 'fix', version: 1, digest: 42 }))).toEqual({
      status: 'pinned',
      pin: { id: 'fix', version: 1, digest: '<non-string>' },
    });
  });

  it('reports missing stage items and a missing owner; a cancelled stage item does not count', () => {
    const incident = resolved(EMPTY_PROJECT_WORKFLOWS, 'incident', 1);
    const pin = { id: 'incident', version: 1 };
    const rules = (doc: XBriefDocument, owner?: string) =>
      lintPlanWorkflow(doc, incident, owner === undefined ? pin : { ...pin, owner }).map((issue) => [issue.rule, issue.itemId]);

    expect(rules(plan(pin, [item('fix-it')]))).toEqual([['workflow-stage-missing', null], ['workflow-owner-missing', null]]);
    expect(lintPlanWorkflow(plan(pin, []), incident, pin)[0].message)
      .toBe('workflow incident@1 needs an active item with metadata.stage "triage" (Triage)');
    expect(rules(plan(pin, [item('triage', { stage: 'triage' }, 'cancelled')]), '@oncall')).toEqual([['workflow-stage-missing', null]]);
    expect(rules(plan(pin, [item('triage', { stage: 'triage' }, 'pending')]), '@oncall')).toEqual([]);
    expect(rules(plan(pin, [item('triage', { stage: 'triage' })]), '   ')).toEqual([['workflow-owner-missing', null]]);
  });

  it('refuses a stage item that names a pipeline stage or an unknown stage', () => {
    const fix = resolved(EMPTY_PROJECT_WORKFLOWS, 'fix', 1);
    const pin = { id: 'fix', version: 1 };
    const issues = lintPlanWorkflow(plan(pin, [item('repro', { stage: 'reproduce' }), item('skip', { stage: 'review' }), item('odd', { stage: 7 })]), fix, pin);
    expect(issues.map((issue) => [issue.rule, issue.itemId])).toEqual([['workflow-stage-unknown', 'skip'], ['workflow-stage-unknown', 'odd']]);
    expect(issues[0].message).toBe('metadata.stage "review" is not a plan-item stage of workflow fix@1 (allowed: reproduce)');
    expect(issues[1].message).toContain('[number]');
  });

  it('requires an active acceptance criterion for every required scenario', () => {
    const workflows = project({ version: 1, policy: { required_scenarios: ['checkout.guest-pays'] } });
    const fix = resolved(workflows, 'fix', 1);
    const pin = { id: 'fix', version: 1 };
    const criterion = (scenario: string) => ({ id: 'repro.ac1', title: 'AC', status: 'pending', metadata: { kind: 'acceptance_criterion', scenario } });
    const rules = (doc: XBriefDocument) => lintPlanWorkflow(doc, fix, pin).map((issue) => issue.rule);

    expect(rules(plan(pin, [item('repro', { stage: 'reproduce' })]))).toEqual(['workflow-scenario-missing']);
    expect(rules(plan(pin, [item('repro', { stage: 'reproduce' }, 'pending', [criterion('checkout.refund')])]))).toEqual(['workflow-scenario-missing']);
    expect(rules(plan(pin, [item('repro', { stage: 'reproduce' }), item('old', {}, 'cancelled', [criterion('checkout.guest-pays')])])))
      .toEqual(['workflow-scenario-missing']);
    expect(rules(plan(pin, [item('repro', { stage: 'reproduce' }, 'pending', [criterion('checkout.guest-pays')])]))).toEqual([]);
  });

  it('stamps digest and resolved on a copy, keeps id, version and owner, and stores no commit or time', () => {
    const incident = resolved(EMPTY_PROJECT_WORKFLOWS, 'incident', 1);
    const doc = plan({ id: 'incident', version: 1, owner: '@oncall-payments' }, [item('triage', { stage: 'triage' })]);
    const before = structuredClone(doc);
    const stamp = workflowStamp(incident);
    const stamped = applyWorkflowPin(doc, stamp);

    expect(doc).toEqual(before);
    expect(stamped).not.toBe(doc);
    const pin = stamped.plan.metadata?.workflow as Record<string, unknown>;
    expect(pin).toEqual({ id: 'incident', version: 1, owner: '@oncall-payments', digest: BUILTIN_DIGESTS.incident, resolved: stamp.resolved });
    expect(pin.resolved).toEqual({
      id: 'incident',
      version: 1,
      title: 'Incident',
      source: 'builtin',
      stages: [
        { id: 'triage', title: 'Triage', kind: 'plan-item', after: [], approval: null, mandatory: false },
        { id: 'implement', title: 'Implement', kind: 'pipeline', after: ['triage'], approval: null, mandatory: true },
        { id: 'review', title: 'Review', kind: 'pipeline', after: ['implement'], approval: null, mandatory: true },
        { id: 'test', title: 'Test', kind: 'pipeline', after: ['review'], approval: null, mandatory: true },
      ],
      approvals: [],
      operatorStartRequired: false,
      requiresOwner: true,
      budget: {},
      requiredScenarios: [],
    });
    const text = JSON.stringify(pin.resolved);
    expect(text).not.toMatch(/[0-9a-f]{40}/);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(Object.isFrozen(pin.resolved)).toBe(false);
  });
});

const BASE_COMMIT = 'c'.repeat(40);
const BLOB_OID = 'd'.repeat(40);

/** A counting fake git serving `manifest` (or no file when null) at the base commit, plus counting deps. */
function fakeGit(manifest: string | null, options: { noBaseRef?: boolean } = {}) {
  const calls: string[][] = [];
  let planHomeCalls = 0;
  const git: ScenarioGit = async (_repoRoot, args) => {
    calls.push(args);
    if (args[0] === 'rev-parse') {
      if (options.noBaseRef) throw Object.assign(new Error('git failed'), { stderr: 'fatal: Needed a single revision' });
      return `${BASE_COMMIT}\n`;
    }
    if (args[0] === 'ls-tree') return manifest === null ? '' : `100644 blob ${BLOB_OID}\t${args[4]}\0`;
    if (args[0] === 'cat-file' && args[1] === '-s') return `${Buffer.byteLength(manifest ?? '')}\n`;
    if (args[0] === 'cat-file' && args[1] === 'blob') return manifest ?? '';
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };
  const deps: Partial<ScenarioCheckDeps> = {
    git,
    planHome: (workspacePath) => {
      planHomeCalls += 1;
      return workspacePath;
    },
    baseBranch: () => 'main',
  };
  return { calls, deps, planHomeCalls: () => planHomeCalls };
}

describe('recipes preserves state on refusal or retry', () => {
  it('refuses an unknown version the same way on every run, without mutating the plan', async () => {
    const doc = plan({ id: 'fix', version: 9 }, [item('repro', { stage: 'reproduce' })]);
    const before = structuredClone(doc);
    for (let run = 0; run < 2; run += 1) {
      const fake = fakeGit(null);
      const result = await checkPlanWorkflow('/ws', doc, fake.deps);
      expect(result.issues).toEqual([{
        itemId: null,
        rule: 'workflow-unknown-version',
        message: 'workflow fix has no version 9; available versions: 1',
        severity: 'error',
      }]);
      expect(result.doc).toEqual(before);
      expect(result.changed).toBe(false);
      expect(result.stamp).toBeNull();
      expect(fake.calls.map((args) => args[0])).toEqual(['rev-parse', 'ls-tree']);
    }
    expect(doc).toEqual(before);
  });

  it('returns the input object itself on a second check of a stamped plan', async () => {
    const first = await checkPlanWorkflow('/ws', plan({ id: 'fix', version: 1 }, [item('repro', { stage: 'reproduce' })]), fakeGit(null).deps);
    expect(first.changed).toBe(true);
    const second = await checkPlanWorkflow('/ws', first.doc, fakeGit(null).deps);
    expect(second.issues).toEqual([]);
    expect(second.changed).toBe(false);
    expect(second.doc).toBe(first.doc);
  });

  it('control: a plan without a workflow pin calls no dependency and returns the input object itself', async () => {
    const doc = plan(undefined, [item('build')]);
    const before = structuredClone(doc);
    const fake = fakeGit(null);
    const workflow = await checkPlanWorkflow('/ws', doc, fake.deps);
    expect(workflow).toEqual({ issues: [], doc, changed: false, stamp: null, manifest: null });
    expect(workflow.doc).toBe(doc);
    const policy = await checkPlanFactoryPolicy('/ws', doc, fake.deps);
    expect(policy).toEqual({ issues: [], doc, changed: false, error: null });
    expect(policy.doc).toBe(doc);
    expect(fake.calls).toEqual([]);
    expect(fake.planHomeCalls()).toBe(0);
    expect(doc).toEqual(before);
  });

  it('reports an unavailable manifest instead of rejecting', async () => {
    const doc = plan({ id: 'fix', version: 1 }, [item('repro', { stage: 'reproduce' })]);
    const noBase = await checkPlanWorkflow('/ws', doc, fakeGit(null, { noBaseRef: true }).deps);
    expect(noBase.issues.map((issue) => issue.rule)).toEqual(['workflow-manifest-unavailable']);
    expect(noBase.manifest).toMatchObject({ status: 'unavailable', reason: 'no-base-ref' });
    expect(noBase.doc).toBe(doc);

    const noHome = await checkPlanWorkflow('/ws', doc, { ...fakeGit(null).deps, planHome: () => { throw new Error('no plan home'); } });
    expect(noHome.manifest).toMatchObject({ status: 'unavailable', reason: 'plan-home-unresolved', detail: 'no plan home' });

    const invalid = await checkPlanFactoryPolicy('/ws', doc, fakeGit('{"version":1,"workflows":[{"id":"fix","version":2,"title":"Mine"}]}').deps);
    expect(invalid.error).toBe('xBRIEF workflow check failed');
    expect(invalid.issues.map((issue) => issue.rule)).toEqual(['workflow-manifest-invalid']);

    const badPin = await checkPlanWorkflow('/ws', plan({ id: 'fix' }), fakeGit(null).deps);
    expect(badPin.issues.map((issue) => issue.rule)).toEqual(['workflow-pin-invalid']);
  });
});

describe('workflowStartRefusal', () => {
  const stampedPlan = (id: string) => {
    const workflow = resolved(EMPTY_PROJECT_WORKFLOWS, id, 1);
    return applyWorkflowPin(plan({ id, version: 1 }), workflowStamp(workflow));
  };
  const automated = ['planning-auto-handoff', 'reactive-lifecycle', 'flywheel:RUN-1'];

  it('refuses an automated start of a plan whose workflow needs an operator approval', () => {
    const doc = stampedPlan('feature');
    for (const startedBy of automated) {
      expect(workflowStartRefusal(doc, { issueId: 'PAN-1', startedBy })).toEqual({
        success: false,
        code: 'workflow-approval-required',
        workflowApprovalRequired: true,
        workflow: 'feature@1',
        approvals: ['design'],
        error: 'PAN-1 needs an operator before work starts: workflow feature@1 requires operator approval of design.',
        hint: 'Review the plan, then start it yourself: Start in the dashboard, or pan start PAN-1.',
      });
    }
  });

  it('allows an operator start, now or earlier, and every start of a plan without an approval rule', () => {
    const feature = stampedPlan('feature');
    expect(workflowStartRefusal(feature, { issueId: 'PAN-1', startedBy: 'operator:dashboard' })).toBeNull();
    expect(workflowStartRefusal(feature, { issueId: 'PAN-1', startedBy: 'operator:cli:pan-start' })).toBeNull();
    expect(workflowStartRefusal(feature, { issueId: 'PAN-1', startedBy: 'reactive-lifecycle', priorStartedBy: 'operator:dashboard' })).toBeNull();
    expect(workflowStartRefusal(feature, { issueId: 'PAN-1', startedBy: 'reactive-lifecycle', priorStartedBy: 'planning-auto-handoff' })).not.toBeNull();
    for (const startedBy of [...automated, 'operator:dashboard']) {
      expect(workflowStartRefusal(stampedPlan('fix'), { issueId: 'PAN-1', startedBy })).toBeNull();
      expect(workflowStartRefusal(plan(undefined, [item('build')]), { issueId: 'PAN-1', startedBy })).toBeNull();
    }
  });

  it('fails closed on a pin without a readable snapshot', () => {
    const unstamped = workflowStartRefusal(plan({ id: 'fix', version: 1 }), { issueId: 'PAN-1', startedBy: 'planning-auto-handoff' });
    expect(unstamped).toMatchObject({
      code: 'workflow-approval-required',
      workflow: 'fix@1',
      approvals: [],
      error: 'PAN-1 needs an operator before work starts: the workflow snapshot of fix@1 could not be read, so an operator must start it.',
    });
    const malformed = stampedPlan('fix');
    (malformed.plan.metadata?.workflow as { resolved: Record<string, unknown> }).resolved.operatorStartRequired = 'no';
    expect(workflowStartRefusal(malformed, { issueId: 'PAN-1', startedBy: 'flywheel:RUN-1' })).toMatchObject({ approvals: [] });
    expect(workflowStartRefusal(plan('fix@1'), { issueId: 'PAN-1', startedBy: 'flywheel:RUN-1' })).toMatchObject({ workflow: 'unreadable' });
    expect(workflowStartRefusal(plan({ id: 'fix', version: 1 }), { issueId: 'PAN-1', startedBy: 'operator:dashboard' })).toBeNull();
  });
});

describe('workflowStageOfItem', () => {
  const fix = resolved(EMPTY_PROJECT_WORKFLOWS, 'fix', 1);
  const items = () => [item('repro', { stage: 'reproduce' }), item('odd', { stage: 'review' }), item('build')];

  it('names the plan-item stage of a stamped pin, and nothing else', () => {
    const doc = applyWorkflowPin(plan({ id: 'fix', version: 1 }, items()), workflowStamp(fix));
    expect(workflowStageOfItem(doc, 'repro')).toBe('reproduce');
    expect(workflowStageOfItem(doc, 'odd')).toBeNull();
    expect(workflowStageOfItem(doc, 'build')).toBeNull();
    expect(workflowStageOfItem(doc, 'missing')).toBeNull();
  });

  it('treats any stage tag as a stage when the pin has no readable snapshot, and none without a pin', () => {
    expect(workflowStageOfItem(plan({ id: 'fix', version: 1 }, items()), 'odd')).toBe('review');
    expect(workflowStageOfItem(plan(undefined, items()), 'repro')).toBeNull();
  });
});
