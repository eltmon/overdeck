/**
 * PAN-5826: a polyrepo merge lands every member or, as far as the forges
 * allow, none of them.
 *
 * The door merges members one after another. Before it merges the first one,
 * `awaitPolyrepoMergeReady` waits until every member's forge says it can merge
 * now (pipelines green for the pinned head, nothing blocking). So a run rarely
 * fails halfway: a member whose pipeline fails, or that conflicts, refuses the
 * whole run before anything lands. A GitHub member the App does not cover
 * reads as ready: `gh` merges or fails, it never arms a merge.
 *
 * A member can still fail after an earlier one landed (main moved, a forge
 * error). Then `disarmPolyrepoMembers` cancels any deferred (auto) merge armed
 * on a member that did not merge, so nothing lands later behind the failed
 * run's back, and reports which members merged.
 */

import { gitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { gitHubRepositoryOfUrl, paceByRepositories, UNPROMPTED_READ_MS } from '../../../../lib/github-state/repository-watch.js';
import type { AutoMergeCancel, ForgeAdapter, ForgeType, MergeReadiness } from '../../../../lib/forge.js';

/** Same bound as the GitLab adapter's own wait (`GITLAB_MERGE_TIMEOUT_MS`). */
export const POLYREPO_READY_TIMEOUT_MS = 15 * 60 * 1000;
export const POLYREPO_READY_POLL_MS = 10_000;

export interface PolyrepoMember {
  repoKey: string;
  forge: ForgeType;
  artifactUrl?: string;
  artifactId?: string;
  cwd: string;
  /** PAN-6735: the member's trusted git environment, for `gh`/`glab`, which run git in `cwd`. */
  env?: NodeJS.ProcessEnv;
  /** The head the door will merge, pinned. */
  head?: string;
  /** PAN-6070: an automatic merge needs a pipeline that ran (`manual` / `skipped` read as pending). */
  requirePipelineRun?: boolean;
}

export type PolyrepoAdapterFor = (forge: ForgeType) => Pick<ForgeAdapter, 'readMergeReadiness' | 'cancelAutoMerge'>;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function readReadiness(member: PolyrepoMember, adapterFor: PolyrepoAdapterFor): Promise<MergeReadiness> {
  try {
    return await adapterFor(member.forge).readMergeReadiness({
      forge: member.forge,
      url: member.artifactUrl,
      id: member.artifactId,
      cwd: member.cwd,
      ...(member.env ? { env: member.env } : {}),
      matchHeadCommit: member.head,
      ...(member.requirePipelineRun ? { requirePipelineRun: true } : {}),
    });
  } catch (err) {
    // A failed read is not a verdict; keep waiting, and the timeout reports it.
    return { state: 'pending', reason: `merge status could not be read (${errorText(err)})` };
  }
}

/**
 * Wait until every member can merge now. Merges nothing. Returns null when
 * all can, or the refusal to report: the first blocked member(s), or the
 * members still pending when the wait runs out. PAN-6070 review: an automatic
 * merge that pushed no target merge passes `timeoutMs: 0` (one check, no
 * wait), so a pending member defers it instead of holding the executor's tick;
 * one that pushed a target merge keeps the full wait to land it (D9).
 * Either way the pending refusal starts with `Cannot merge: after `.
 */
export async function awaitPolyrepoMergeReady(
  members: readonly PolyrepoMember[],
  adapterFor: PolyrepoAdapterFor,
  options: { timeoutMs?: number } = {},
): Promise<string | null> {
  const timeoutMs = options.timeoutMs ?? POLYREPO_READY_TIMEOUT_MS;
  const waited = timeoutMs >= 60_000 ? `${timeoutMs / 60_000} minutes` : 'one readiness check';
  const deadline = Date.now() + timeoutMs;
  const pace = paceByRepositories();
  const isGitHub = (member: PolyrepoMember) => gitHubLocalState() !== null && gitHubRepositoryOfUrl(member.artifactUrl) !== null;
  const last = new Map<PolyrepoMember, MergeReadiness>();
  let gitHubReadAt = 0;
  let readAll = true;
  try {
  for (;;) {
    // PAN-7396: while another forge is polled, a GitHub member is read again on a change, or once a minute.
    const gitHubDue = readAll || pace.changed() || Date.now() - gitHubReadAt >= UNPROMPTED_READ_MS
      || !members.some((member) => last.get(member)?.state === 'pending' && !isGitHub(member));
    if (gitHubDue) gitHubReadAt = Date.now();
    const kept = (member: PolyrepoMember) => (!gitHubDue && isGitHub(member) ? last.get(member) : undefined);
    const keptSome = members.some((member) => kept(member) !== undefined);
    const readings = await Promise.all(members.map(async (member) => ({
      member,
      readiness: kept(member) ?? await readReadiness(member, adapterFor),
    })));
    for (const { member, readiness } of readings) last.set(member, readiness);
    readAll = false;
    const blocked = readings.filter(({ readiness }) => readiness.state === 'blocked');
    if (blocked.length > 0) {
      const why = blocked.map(({ member, readiness }) => `${member.repoKey} ${'reason' in readiness ? readiness.reason : ''}`).join('; ');
      return `Cannot merge: ${why}; no repo was merged`;
    }
    const pending = readings.filter(({ readiness }) => readiness.state === 'pending');
    if (pending.length === 0) {
      if (!keptSome) return null;
      // Every member must be ready in one and the same reading.
      readAll = true;
      continue;
    }
    if (Date.now() >= deadline) {
      const why = pending.map(({ member, readiness }) => `${member.repoKey} ${'reason' in readiness ? readiness.reason : ''}`).join('; ');
      return `Cannot merge: after ${waited}, ${why}; no repo was merged`;
    }
    await pace.wait(pending.map(({ member }) => member.artifactUrl ?? member.forge), POLYREPO_READY_POLL_MS, deadline);
  }
  } finally {
    pace.stop();
  }
}

/**
 * After a failed run: cancel any deferred merge armed on a member that did not
 * merge, and report which members merged. `landed` holds the members the door
 * confirmed merged; the forge's answer adds any that landed anyway.
 */
export async function disarmPolyrepoMembers(
  members: readonly PolyrepoMember[],
  landed: ReadonlySet<string>,
  adapterFor: PolyrepoAdapterFor,
): Promise<string> {
  return (await disarmPolyrepoMembersOutcome(members, landed, adapterFor)).report;
}

/**
 * {@link disarmPolyrepoMembers} with the members found merged and those whose
 * state could not be read (PAN-6070 review: an automatic attempt that finds a
 * member landed during cleanup is a half-landed set, never a deferral).
 */
export async function disarmPolyrepoMembersOutcome(
  members: readonly PolyrepoMember[],
  landed: ReadonlySet<string>,
  adapterFor: PolyrepoAdapterFor,
): Promise<{ report: string; merged: string[]; unknown: string[] }> {
  const merged: string[] = [];
  const notMerged: string[] = [];
  const cancelled: string[] = [];
  const unknown: string[] = [];
  for (const member of members) {
    if (landed.has(member.repoKey)) {
      merged.push(member.repoKey);
      continue;
    }
    let result: AutoMergeCancel;
    try {
      result = await adapterFor(member.forge).cancelAutoMerge({
        forge: member.forge,
        url: member.artifactUrl,
        id: member.artifactId,
        cwd: member.cwd,
        ...(member.env ? { env: member.env } : {}),
      });
    } catch (err) {
      unknown.push(`${member.repoKey} (${errorText(err)})`);
      continue;
    }
    if (result === 'merged') {
      merged.push(member.repoKey);
    } else {
      notMerged.push(member.repoKey);
      if (result === 'cancelled') cancelled.push(member.repoKey);
    }
  }
  const parts = [
    `merged: ${merged.join(', ') || 'none'}`,
    `not merged: ${notMerged.join(', ') || 'none'}`,
  ];
  if (cancelled.length > 0) parts.push(`auto-merge cancelled on: ${cancelled.join(', ')}`);
  if (unknown.length > 0) parts.push(`could not confirm merge state or cancel auto-merge on: ${unknown.join(', ')}`);
  return { report: parts.join('; '), merged, unknown };
}
