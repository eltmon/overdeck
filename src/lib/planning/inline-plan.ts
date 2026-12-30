/**
 * The small path (PAN-7326): `pan start <id> --plan inline` starts one work
 * agent that writes a short plan, finalizes it and builds it in one session.
 *
 * Its only state is the `inline-plan` tag on the provisional spec that
 * `writeAutoStartXBrief` writes. Finalize replaces that spec, and the tag goes
 * with it. This module owns when the small path starts, how large a plan may be
 * without a PRD, and whether a workspace still waits for its real plan.
 *
 * The tracker, backlog, member and spec modules load lazily: the prompt builder,
 * the task verbs and the synthesizer import this file for the tag alone.
 */
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';

import { Effect } from 'effect';

import type { NodePlanning, NodeSize } from '../backlog/types.js';
import { hostGitEnv } from '../git/folder-git.js';
import { resolvePlanHome } from '../pan-dir/paths.js';
import { issueIdFromWorkspacePath } from '../xbrief/io.js';
import type { XBriefDocument } from '../xbrief/types.js';
import { isFlaggedByLabels } from './plan-critique.js';

const execFileAsync = promisify(execFile);

export const INLINE_PLAN_TAG = 'inline-plan';
export const INLINE_MAX_ITEMS = 3;
export const INLINE_MAX_FILES = 6;

export interface InlineFacts {
  /** `--plan inline` was given. */
  requested: boolean;
  /** Backlog size, or null when the issue has none. */
  size: NodeSize | null;
  backlogPlanning: NodePlanning | null;
  /** Null when the labels could not be read; `'not-read'` when no answer depends on them. */
  labels: readonly string[] | null | 'not-read';
  remote: boolean;
  swarmActive: boolean;
  deft: boolean;
  spansProjects: boolean;
  /** Why its push policy refuses the small path, or null. */
  pushRefusal: string | null;
}

export type InlineDecision =
  | { use: true; reason: string }
  | { use: false; reason: string };

const no = (reason: string): InlineDecision => ({ use: false, reason });

/** Why an automatic start is not even a candidate, or null. */
function automaticMiss(facts: Pick<InlineFacts, 'size' | 'backlogPlanning'>): string | null {
  if (facts.size === null) return 'the backlog has no size for it';
  if (facts.size !== 'XS') return `its backlog size is ${facts.size}, not XS`;
  if (facts.backlogPlanning !== 'auto') return `the backlog sets its planning to ${facts.backlogPlanning ?? 'nothing'}`;
  return null;
}

/** FR-5 and FR-6. Pure: the caller gathers the facts. */
export function decideInlinePlanning(facts: InlineFacts): InlineDecision {
  const miss = facts.requested ? null : automaticMiss(facts);
  if (miss) return no(miss);
  if (facts.remote) return no('it starts on a remote machine');
  if (facts.swarmActive) return no('its swarm is active');
  if (facts.deft) return no('it runs on the Deft pipeline');
  if (facts.spansProjects) return no('it spans registered projects');
  if (facts.pushRefusal) return no(facts.pushRefusal);
  if (facts.labels === null || facts.labels === 'not-read') return no('its labels could not be read');
  const critic = facts.labels.find((label) => isFlaggedByLabels([label]));
  if (critic) return no(`its label "${critic}" needs an independent plan critique`);
  return { use: true, reason: facts.requested ? '--plan inline' : 'backlog size XS' };
}

/**
 * PAN-8059: a project that stays on this computer (`never`) takes the small path, because nothing waits
 * for a push there. A private ticket never takes it (PAN-8090), because an inline plan is committed on the
 * branch. Any other refusal names the value as the file has it, a typo included.
 */
async function pushRefusalOf(issueId: string): Promise<string | null> {
  const [{ issuePushPolicy }, { issueStaysLocal }, { issueProjectConfig }, { splitWorkflowRefusal }] = await Promise.all([
    import('../projects/push-policy.js'),
    import('../projects/stays-local.js'),
    import('../issue-project-path.js'),
    import('../projects/plan-place.js'),
  ]);
  const split = splitWorkflowRefusal(issueId);
  if (split) return split;
  if (issuePushPolicy(issueId) === 'agent' || issueStaysLocal(issueId)) return null;
  let value: unknown;
  try { value = issueProjectConfig(issueId)?.push_policy; } catch { /* projects.yaml cannot be read */ }
  if (value === undefined || value === null || value === 'agent') return 'its push policy could not be read';
  return `its project sets push_policy: ${typeof value === 'string' ? value : JSON.stringify(value)}`;
}

/**
 * The facts for one start. An automatic start of anything but an `XS` issue
 * asks the tracker nothing. A source that throws counts against the small path.
 */
export async function gatherInlineFacts(input: {
  issueId: string;
  projectRoot: string;
  explicit: boolean;
  remote: boolean;
  swarmActive: boolean;
}): Promise<InlineFacts> {
  const { issueId, projectRoot, explicit, remote, swarmActive } = input;
  const facts: InlineFacts = {
    requested: explicit, size: null, backlogPlanning: null, labels: 'not-read',
    remote, swarmActive, deft: false, spansProjects: false, pushRefusal: null,
  };
  try {
    const { readSequenceCached, sequencePathFor } = await import('../backlog/pickup-input.js');
    const read = await readSequenceCached(sequencePathFor(resolvePlanHome(projectRoot)));
    const node = read.kind === 'ok' ? read.doc.nodes.find((n) => n.issue.toUpperCase() === issueId.toUpperCase()) : undefined;
    if (node) Object.assign(facts, { size: node.size, backlogPlanning: node.planning });
  } catch { /* no readable backlog: no size */ }
  if (!explicit && automaticMiss(facts)) return facts;

  const [{ defaultGetIssueLabels }, { isDeftPipelineIssue }, { hasRegisteredMembers }] = await Promise.all([
    import('../cloister/auto-merge-eligibility.js'),
    import('../deft/issue-pipeline.js'),
    import('../workspace-manager/issue-members.js'),
  ]);
  facts.deft = await isDeftPipelineIssue(issueId);
  try { facts.spansProjects = hasRegisteredMembers(issueId); } catch { facts.spansProjects = true; }
  facts.pushRefusal = await pushRefusalOf(issueId);
  facts.labels = await defaultGetIssueLabels(issueId).catch(() => null);
  return facts;
}

function namedFiles(doc: XBriefDocument): string[] {
  const files = new Set<string>();
  for (const item of doc.plan.items) {
    if (item.status === 'cancelled') continue;
    const scope = item.metadata?.files_scope;
    for (const entry of Array.isArray(scope) ? scope : []) {
      if (typeof entry === 'string' && entry.trim()) files.add(entry.trim().replace(/^(\.\/)+/, ''));
    }
  }
  return [...files];
}

/** Active items (not cancelled) and distinct `metadata.files_scope` entries. */
export function inlinePlanSize(doc: XBriefDocument): { items: number; files: number } {
  return { items: doc.plan.items.filter((item) => item.status !== 'cancelled').length, files: namedFiles(doc).length };
}

/** Why the plan needs a PRD, or null within the limit. A glob can cover any number of files, so it needs one. */
export function inlineLimitExcess(doc: XBriefDocument): string | null {
  const { items, files } = inlinePlanSize(doc);
  if (items > INLINE_MAX_ITEMS || files > INLINE_MAX_FILES) {
    return `This plan has ${items} items and names ${files} files; the small path allows ${INLINE_MAX_ITEMS} and ${INLINE_MAX_FILES} without a PRD.`;
  }
  const glob = namedFiles(doc).find((entry) => /[*?{]/.test(entry));
  if (glob) return `This plan names the pattern "${glob}"; the small path needs exact file names without a PRD.`;
  return null;
}

export function withinInlineLimit(doc: XBriefDocument): boolean {
  return inlineLimitExcess(doc) === null;
}

/** True while `doc`, a canonical spec, is still the small path's provisional spec. */
export function isInlineProvisional(doc: XBriefDocument | null): boolean {
  const tags = doc?.plan?.tags;
  return Array.isArray(tags) && tags.includes(INLINE_PLAN_TAG);
}

/** `doc` without the marker, in case the agent copied it from the provisional spec. */
export function withoutInlineTag(doc: XBriefDocument): XBriefDocument {
  return isInlineProvisional(doc)
    ? { ...doc, plan: { ...doc.plan, tags: doc.plan.tags!.filter((tag) => tag !== INLINE_PLAN_TAG) } }
    : doc;
}

/** Whether the workspace's canonical spec (never the draft) is provisional. A missing or unreadable spec is not. */
export async function inlinePlanPending(workspacePath: string): Promise<boolean> {
  try {
    const issueId = issueIdFromWorkspacePath(workspacePath);
    if (!issueId) return false;
    const { findSpecByIssue } = await import('../pan-dir/specs.js');
    const entry = await Effect.runPromise(findSpecByIssue(workspacePath, issueId));
    return isInlineProvisional(entry?.document ?? null);
  } catch {
    return false;
  }
}

function realpathOrSelf(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/**
 * Staged paths outside `.pan/` in every repository the finalize commit takes
 * the whole index of: the workspace root and, in a polyrepo with
 * `pan_records.repo`, the plan home. Throws when git fails. A root without a
 * `.git` is skipped, because git would answer for the checkout around it. By
 * default git runs through `hostGitEnv`: a forwarded finalize is host git in a
 * folder the agent can write.
 */
export async function stagedOutsidePan(
  workspacePath: string,
  envFor: (dir: string) => Promise<NodeJS.ProcessEnv | undefined> = hostGitEnv,
): Promise<string[]> {
  const dirs = new Map([workspacePath, resolvePlanHome(workspacePath)].map((dir) => [realpathOrSelf(dir), dir]));
  const staged: string[] = [];
  for (const dir of dirs.values()) {
    if (!existsSync(join(dir, '.git'))) continue;
    // The ceiling keeps git from answering for the checkout around `dir` when its `.git` is broken.
    const env = { ...(await envFor(dir) ?? process.env), GIT_CEILING_DIRECTORIES: dirname(realpathOrSelf(dir)) };
    const { stdout } = await execFileAsync('git', ['diff', '--cached', '--name-only', '--no-renames', '-z'], {
      cwd: dir, encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024, env,
    });
    const outside = stdout.split('\0').filter((path) => path && !path.startsWith('.pan/'));
    staged.push(...outside.map((path) => join(relative(realpathOrSelf(workspacePath), realpathOrSelf(dir)), path)));
  }
  return staged;
}
