/**
 * PAN-7198: whether an issue went to work without a plan, for the derived issue
 * state (`derived-issue-state.ts`). `planEvidenceFor` looks for a plan and is
 * called by both loaders; `derivePlanFact` is the pure rule.
 *
 * A plan is found wherever `GET /api/workspaces/:id/plan` finds one, so the Plan
 * phase and the Plan tab agree: a finalized spec, a draft in the workspace, a
 * plan in the legacy `vbrief/` folders, or a spec on the remote default branch.
 *
 * Types are structural here, so this module does not import
 * `derived-issue-state.ts` back (`lint:circular` counts type-only imports).
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { Effect } from 'effect';
import { isPaneStateLive, type BackendPane, type DerivedIssueState, type IssueState } from '@overdeck/contracts';

import { findWorkspaceDraftPlan } from '../xbrief/io.js';
import { LEGACY_VBRIEF_LIFECYCLE_DIRS, parseXBriefFilename, resolveXBriefDir } from '../xbrief/lifecycle.js';
import { listOriginSpecs } from '../xbrief/origin-plans.js';

/** What a search for the issue's plan found. Absent: nothing has started, or git could not answer. */
export type PlanEvidence = 'found' | 'none-in-workspace' | 'none-on-record';

/** Whether an issue has a plan outside its workspace; `undefined` when that cannot be known. */
export type RecordedPlanLookup = (issueId: string) => boolean | undefined;

export function derivePlanFact(
  facts: { readonly specExists: boolean; readonly panes: readonly BackendPane[]; readonly planEvidence?: PlanEvidence },
  state: IssueState,
): DerivedIssueState['plan'] {
  if (facts.specExists || state === 'backlog' || state === 'parked' || state === 'planned') return undefined;
  if (facts.planEvidence === undefined || facts.planEvidence === 'found') return undefined;
  if (state === 'working' && facts.panes.some((pane) => pane.role === 'plan' && isPaneStateLive(pane.state))) return 'planning';
  return facts.planEvidence === 'none-in-workspace' ? 'missing' : 'unrecorded';
}

/** PAN-8026: a parked issue would be `planned` if it were not parked. Every other state says by itself what its plan is. */
export function planWrittenFact(facts: { readonly specExists: boolean }, state: IssueState): DerivedIssueState['planWritten'] {
  return state === 'parked' && facts.specExists ? true : undefined;
}

/** Upper-case ids with a plan in the legacy `<project>/vbrief/<lifecycle>/` folders. */
async function listLegacyPlanIssues(projectPath: string): Promise<Set<string>> {
  const listings = await Promise.all(LEGACY_VBRIEF_LIFECYCLE_DIRS.map((dir) => (
    readdir(resolveXBriefDir(projectPath, dir)).catch(() => [] as string[])
  )));
  return new Set(listings.flat().flatMap((name) => parseXBriefFilename(name)?.issueId.toUpperCase() ?? []));
}

/** One read of the legacy folders and of the remote default branch, for every issue of a project. */
export async function readRecordedPlans(projectPath: string): Promise<RecordedPlanLookup> {
  const [legacy, origin] = await Promise.all([listLegacyPlanIssues(projectPath), listOriginSpecs(projectPath)]);
  return (issueId) => legacy.has(issueId) || origin?.has(issueId);
}

/**
 * Looks for the issue's plan, cheapest place first. `recordedPlans` is a
 * function, so git runs only for an issue that no plan on disk settles.
 */
export async function planEvidenceFor(
  issueId: string,
  projectPath: string,
  facts: { readonly specExists: boolean; readonly hasWorkspaceDir: boolean; readonly pastPlanning: boolean },
  recordedPlans: () => Promise<RecordedPlanLookup>,
): Promise<PlanEvidence | undefined> {
  if (facts.specExists) return 'found';
  if (!facts.pastPlanning) return undefined;
  if (facts.hasWorkspaceDir) {
    const workspace = join(projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);
    // A draft that cannot be read is still a draft.
    const draft = await Effect.runPromise(findWorkspaceDraftPlan(workspace)).catch(() => workspace);
    if (draft) return 'found';
  }
  const recorded = (await recordedPlans())(issueId.toUpperCase());
  if (recorded === undefined) return undefined;
  if (recorded) return 'found';
  return facts.hasWorkspaceDir ? 'none-in-workspace' : 'none-on-record';
}
