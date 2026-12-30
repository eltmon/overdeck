/**
 * The approved plan of an issue (PAN-7128 D-8).
 *
 * Item kind decides whether an item may close without a commit, so it must
 * come from a copy of the plan the work agent cannot edit: the local plan
 * store's spec (outside every repository) when the store has one, else the
 * spec blob at the plan-integrity gate's reference commit
 * (`resolvePlanReference`). The workspace's `.pan/specs` copy is never read
 * here, committed or not. When neither source exists the read throws
 * `ApprovedPlanUnavailableError`, and callers refuse the close.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { resolvePlanReference } from '../cloister/plan-integrity-run.js';
import { hostGitEnv } from '../git/folder-git.js';
import { targetRefOf } from '../projects/stays-local.js';
import { parseXBriefDocument } from './io.js';
import { hasLocalPlan, localPlanSpecPath } from './local-plan-store.js';
import type { XBriefDocument } from './types.js';

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export class ApprovedPlanUnavailableError extends Error {
  /** `notInGit`: git was read and holds no finalized spec of the issue. */
  constructor(issueId: string, detail: string, readonly notInGit = false) {
    super(`The approved plan for ${issueId} could not be read (${detail}); run pan plan finalize again.`);
    this.name = 'ApprovedPlanUnavailableError';
  }
}

export interface ReadApprovedPlanInput {
  issueId: string;
  /** The plan home that holds `.pan/specs/` for the issue. */
  planHome: string;
  /** The target branch; its ref (`targetRefOf`) bounds the reference search when it exists. */
  targetBranch: string;
}

async function refExists(planHome: string, ref: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['rev-parse', '--verify', '--quiet', ref], {
      cwd: planHome,
      env: await hostGitEnv(planHome),
      encoding: 'utf-8',
    });
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

export async function readApprovedPlan({ issueId, planHome, targetBranch }: ReadApprovedPlanInput): Promise<XBriefDocument> {
  if (hasLocalPlan(issueId)) {
    const stored = localPlanSpecPath(issueId);
    if (existsSync(stored)) return parseXBriefDocument(await readFile(stored, 'utf-8'), stored);
  }

  let reference;
  try {
    const target = targetRefOf(issueId, targetBranch);
    reference = await resolvePlanReference(planHome, issueId, (await refExists(planHome, target)) ? target : null);
  } catch (error) {
    throw new ApprovedPlanUnavailableError(issueId, error instanceof Error ? error.message.split('\n')[0]! : String(error));
  }
  // Spec filenames start with their date, so the last sorted path is the newest.
  const path = reference?.specPaths.at(-1);
  if (!reference || !path) throw new ApprovedPlanUnavailableError(issueId, 'no finalized spec was found in git', true);

  const { stdout } = await execFileAsync('git', ['show', `${reference.sha}:${path}`], {
    cwd: planHome,
    env: await hostGitEnv(planHome),
    encoding: 'utf-8',
    maxBuffer: GIT_MAX_BUFFER,
  });
  return parseXBriefDocument(stdout, `${reference.sha.slice(0, 8)}:${path}`);
}
