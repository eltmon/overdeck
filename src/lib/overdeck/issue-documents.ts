/**
 * An issue's plan and PRD, for display (PAN-7324).
 *
 * One reader for the PRD, the plan, the tasks and the acceptance criteria, so
 * they are found in the same places: the issue's workspace, then the project's
 * local folder, then the remote default branch as the last fetch left it. A
 * finished issue has no workspace, and the local folder can lag behind origin.
 * A plan is looked for on the issue's own branch last (PAN-8011): before the work
 * starts it can be there and nowhere else.
 *
 * Gates and writers keep their own on-disk reads: a document that is only on
 * origin or on a branch cannot be written, and must not satisfy a check of the local files.
 */
import { readFile } from 'node:fs/promises';
import { join, sep } from 'node:path';

import { Effect } from 'effect';

import { findPrdAnywhere, readPrdContent, type PrdFormat, type PrdStatus } from '../prd-locations.js';
import { continueStatePath, itemStatusesOf, type ContinueItemsMap, type ContinueState } from '../xbrief/continue-state.js';
import { readBranchPlan } from '../xbrief/branch-plan.js';
import { applyItemStatuses, continuePlanHomeForWorkspace, findPlan, readPlan } from '../xbrief/io.js';
import { readOriginPlan, readOriginPrd, type OriginPlan } from '../xbrief/origin-plans.js';
import type { XBriefDocument } from '../xbrief/types.js';
import { findXBriefByIssue } from '../xbrief/xbrief-index.js';

/** Where a document was read from. `origin` is the remote default branch and `branch` the issue's own: neither can be written. */
export type DocumentPlace = 'workspace' | 'local' | 'origin' | 'branch';

export interface IssuePlan {
  /** The plan with the recorded item statuses applied. */
  doc: XBriefDocument;
  /** The recorded state of each item: status, claim, evidence. */
  items: ContinueItemsMap;
  /** The file's own text, without the recorded statuses. */
  readText: () => Promise<string>;
  /** The file, or `<ref>:<path>` for `origin` and `branch`. */
  path: string;
  readFrom: DocumentPlace;
}

export interface IssuePrd {
  content: string;
  /** The file or folder, or `<ref>:<path>` for `origin`. */
  path: string;
  status: PrdStatus;
  format: PrdFormat;
  readFrom: DocumentPlace;
}

function workspaceOf(projectPath: string, issueId: string): string {
  return join(projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);
}

function placeOf(path: string, workspacePath: string): DocumentPlace {
  return path.startsWith(workspacePath + sep) ? 'workspace' : 'local';
}

function fromGit(plan: OriginPlan, readFrom: DocumentPlace): IssuePlan {
  return {
    doc: applyItemStatuses(plan.doc, plan.statuses),
    items: plan.items,
    readText: () => Promise.resolve(plan.text),
    path: plan.path,
    readFrom,
  };
}

/** The issue's plan, or null when it has none. Rejects when the file on disk is not a readable plan. */
export async function readIssuePlan(projectPath: string, issueId: string): Promise<IssuePlan | null> {
  const workspacePath = workspaceOf(projectPath, issueId);
  // `findPlan` looks in the workspace, then in the local folder; the index also knows the legacy `vbrief/` folders.
  const path = await Effect.runPromise(findPlan(workspacePath))
    ?? (await Effect.runPromise(findXBriefByIssue(projectPath, issueId)))?.path;
  if (path) {
    const doc = await Effect.runPromise(readPlan(path));
    // No continue file, or an unreadable one, means that no status is recorded.
    const state = await readFile(continueStatePath(continuePlanHomeForWorkspace(workspacePath, issueId), issueId), 'utf-8')
      .then((raw) => JSON.parse(raw) as ContinueState)
      .catch(() => null);
    return {
      doc: applyItemStatuses(doc, itemStatusesOf(state)),
      items: state?.items ?? {},
      readText: () => readFile(path, 'utf-8'),
      path,
      readFrom: placeOf(path, workspacePath),
    };
  }
  const origin = await readOriginPlan(projectPath, issueId);
  if (origin) return fromGit(origin, 'origin');
  const branch = await readBranchPlan(projectPath, issueId);
  return branch.kind === 'found' ? fromGit(branch.plan, 'branch') : null;
}

/** The issue's PRD, or null when no readable one exists. */
export async function readIssuePrd(projectPath: string, issueId: string): Promise<IssuePrd | null> {
  const workspacePath = workspaceOf(projectPath, issueId);
  const location = findPrdAnywhere(projectPath, issueId, workspacePath);
  const content = location && await readPrdContent(location);
  if (location && content !== null) {
    return { content, path: location.path, status: location.status, format: location.format, readFrom: placeOf(location.path, workspacePath) };
  }
  const origin = await readOriginPrd(projectPath, issueId);
  return origin && { content: origin.text, path: origin.path, status: 'draft', format: 'pan-draft', readFrom: 'origin' };
}
