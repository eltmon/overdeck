import { describe, expect, it, vi } from 'vitest';
import { assertWorkStartAllowed, WorkflowApprovalRequiredError } from '../workflow-start-gate.js';
import { applyWorkflowPin, EMPTY_PROJECT_WORKFLOWS, resolveWorkflow, workflowStamp } from '../../xbrief/factory-recipes.js';
import type { AgentState } from '../agent-state-read.js';
import type { XBriefDocument } from '../../xbrief/types.js';

function featurePlan(): XBriefDocument {
  const resolution = resolveWorkflow(EMPTY_PROJECT_WORKFLOWS, 'feature', 1);
  if (resolution.status !== 'resolved') throw new Error('feature@1 must resolve');
  const doc = {
    xBRIEFInfo: { version: '0.8' },
    plan: { id: 'pan-1', title: 'Plan', status: 'proposed', metadata: { workflow: { id: 'feature', version: 1 } }, items: [], edges: [] },
  } as unknown as XBriefDocument;
  return applyWorkflowPin(doc, workflowStamp(resolution.workflow));
}

const noPriorAgent = () => null;

describe('assertWorkStartAllowed', () => {
  it('throws the unchanged missing-plan message when the plan is absent', () => {
    expect(() => assertWorkStartAllowed(
      { issueId: 'PAN-1', role: 'work', workspace: '/ws', startedBy: 'operator:dashboard' },
      { readPlan: () => null, readAgentState: noPriorAgent },
    )).toThrow(new Error('The required xBRIEF checklist for PAN-1 is missing or unreadable. Run planning before spawning a work agent.'));
  });

  it('throws WorkflowApprovalRequiredError for an automated start of a feature@1 plan', () => {
    const readAgentState = vi.fn(noPriorAgent);
    let thrown: unknown;
    try {
      assertWorkStartAllowed({ issueId: 'PAN-1', role: 'work', workspace: '/ws', startedBy: 'planning-auto-handoff' }, { readPlan: featurePlan, readAgentState });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(WorkflowApprovalRequiredError);
    expect((thrown as WorkflowApprovalRequiredError).refusal).toMatchObject({ code: 'workflow-approval-required', workflow: 'feature@1', approvals: ['design'] });
    expect((thrown as Error).message).toBe(
      'PAN-1 needs an operator before work starts: workflow feature@1 requires operator approval of design. '
      + 'Review the plan, then start it yourself: Start in the dashboard, or pan start PAN-1.',
    );
    expect(readAgentState).toHaveBeenCalledWith('agent-pan-1');
  });

  it('returns for an operator start, or when an operator started the issue before', () => {
    expect(() => assertWorkStartAllowed(
      { issueId: 'PAN-1', role: 'work', workspace: '/ws', startedBy: 'operator:cli:pan-start' },
      { readPlan: featurePlan, readAgentState: noPriorAgent },
    )).not.toThrow();
    expect(() => assertWorkStartAllowed(
      { issueId: 'PAN-1', role: 'work', workspace: '/ws', startedBy: 'reactive-lifecycle' },
      { readPlan: featurePlan, readAgentState: () => ({ startedBy: 'operator:dashboard' }) as AgentState },
    )).not.toThrow();
  });

  it('refuses every role but knowledge, slots included, for an issue that tracks adopted PRs on their own branches (PAN-6983)', () => {
    const refusal = 'PAN-1 tracks adopted PRs on their own branches; Overdeck agents do not work on them.';
    const deps = { readPlan: featurePlan, readAgentState: noPriorAgent, adoptedRefusal: () => refusal };
    for (const input of [
      { issueId: 'PAN-1', role: 'work' as const, workspace: '/ws', startedBy: 'operator:dashboard' },
      { issueId: 'PAN-1', role: 'work' as const, workspace: '/ws', slotItemId: 'item-1' },
      { issueId: 'PAN-1', role: 'strike' as const, workspace: '/ws' },
    ]) {
      expect(() => assertWorkStartAllowed(input, deps)).toThrow(new Error(refusal));
    }
    expect(() => assertWorkStartAllowed({ issueId: 'PAN-1', role: 'knowledge', workspace: '/ws' }, deps)).not.toThrow();
  });

  it('never reads the plan for a slot spawn or the strike and knowledge roles', () => {
    const readPlan = vi.fn(featurePlan);
    const readAgentState = vi.fn(noPriorAgent);
    assertWorkStartAllowed({ issueId: 'PAN-1', role: 'work', workspace: '/ws', slotItemId: 'item-1', startedBy: 'flywheel:RUN-1' }, { readPlan, readAgentState });
    assertWorkStartAllowed({ issueId: 'PAN-1', role: 'strike', workspace: '/ws', startedBy: 'flywheel:RUN-1' }, { readPlan, readAgentState });
    assertWorkStartAllowed({ issueId: 'PAN-1', role: 'knowledge', workspace: '/ws', startedBy: 'flywheel:RUN-1' }, { readPlan, readAgentState });
    expect(readPlan).not.toHaveBeenCalled();
    expect(readAgentState).not.toHaveBeenCalled();
  });
});
