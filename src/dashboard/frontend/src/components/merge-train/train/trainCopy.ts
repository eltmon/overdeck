/**
 * Every user-facing string of the `MergeTrain` component (PAN-4753 WI-10),
 * plus the pure helpers that build them, so tests import the exact copy.
 * Plain inputs only: this module never imports a component.
 */
import type {
  BatchWindowState,
  BlockerType,
  BoardProject,
  ManualMergeReason,
  MergeStepKey,
  RecentMerge,
  StrikeState,
  UatGenerationPayload,
} from './boardTypes';

export interface ConfirmCopy {
  title: string;
  message: string;
  confirmLabel: string;
  variant?: 'default' | 'destructive';
  /** For a merge without the red button: the question opens with the focus on Cancel. */
  focusCancel?: boolean;
}

/** Short display name: uat/pan-otter-0610 → pan-otter-0610. */
export function shortName(name: string): string {
  return name.replace(/^uat\//, '');
}

export const MODE_CHIP: Record<BoardProject['mode'], string> = {
  auto: 'Auto-merge',
  hold: 'Holds for UAT',
};

export const MANUAL_MERGE_CHIP = 'Merges by hand';

export const MANUAL_MERGE_REASON: Record<ManualMergeReason, string> = {
  disabled: 'Automatic merging is turned off on this server (OVERDECK_DISABLE_AUTO_MERGE=1).',
  polyrepo: 'Automatic merging is off for this multi-repo project until its projects.yaml entry sets auto_merge_polyrepo: true.',
  gitlab: 'Overdeck does not merge GitLab merge requests automatically.',
};

/** PAN-5965: the mode chip; an auto project nothing merges in on its own says so. */
export function modeChip(project: Pick<BoardProject, 'mode' | 'manualMerge'>): string {
  if (project.mode === 'hold') return MODE_CHIP.hold;
  return project.manualMerge ? MANUAL_MERGE_CHIP : MODE_CHIP.auto;
}

export const TRAIN_SWITCH_LABEL = 'Train';
export const TRAIN_SWITCH_TITLE_ON = 'The merge train is on for this project. Turn it off to merge each ready PR on its own.';
export const TRAIN_SWITCH_TITLE_ON_MANUAL = 'The merge train is on for this project. Turning it off stops batches; nothing here merges on its own either way.';
export const TRAIN_SWITCH_TITLE_OFF = 'The merge train is off for this project. Turn it on to follow the merge train for all projects.';

/**
 * D4: with the train off nothing batches, and every ready PR still merges on
 * its own after the cooldown (only `OVERDECK_DISABLE_AUTO_MERGE=1` stops
 * automatic merges), so the banners say that rather than "nothing merges" —
 * except in a manual-merge project (`BoardProject.manualMerge`: single-repo
 * GitLab, a polyrepo project that has not opted in with
 * `auto_merge_polyrepo: true` (PAN-6070), or the kill switch, PAN-5965),
 * where nothing merges on its own either way, train on or off.
 */
const OFF_AUTO = 'No batches assemble; each ready PR merges on its own after the cooldown.';
// A hold project batches every held feature (R1 rule 1), and batching stops
// with the train off, so nothing there merges on its own.
const OFF_HOLD = 'No batches assemble, so features held for UAT wait until the train is on again. The issue page\'s Merge button still merges one by hand.';
const OFF_MANUAL = 'No batches assemble and nothing merges on its own. Merge each ready PR with the Merge button on its issue page.';
function offTail(project: Pick<BoardProject, 'mode' | 'manualMerge'>): string {
  if (project.mode === 'hold') return OFF_HOLD;
  if (project.manualMerge) return `${OFF_MANUAL} ${MANUAL_MERGE_REASON[project.manualMerge]}`;
  return OFF_AUTO;
}
export function trainOffBanner(project: Pick<BoardProject, 'mode' | 'manualMerge'>): string {
  return `Train off. ${offTail(project)}`;
}
export function masterOffBanner(project: Pick<BoardProject, 'mode' | 'manualMerge'>): string {
  return `Merge train is off for all projects. ${offTail(project)}`;
}
export const RETRY_ASSEMBLY_LABEL = 'Retry batch assembly';

/** The card's intro line, by mode and batch window (D4). */
export function introLine(project: Pick<BoardProject, 'mode' | 'polyrepo' | 'window' | 'cooldownMinutes' | 'manualMerge' | 'enabled'>): string {
  if (project.mode === 'hold') {
    const base = 'Ready features are tested together in a batch on a live UAT stack. Nothing reaches main until you merge the batch.';
    const repos = project.polyrepo ?? [];
    return repos.length > 1 ? `${base} Each feature spans ${repos.join(' + ')}.` : base;
  }
  if (project.manualMerge) {
    return `${MANUAL_MERGE_REASON[project.manualMerge]} With the train on, two or more ready features are tested together in a batch that you merge. A single ready feature waits for the Merge button on its issue page.`;
  }
  // PAN-6070 (D5): with the train on, a polyrepo batch is never auto-promoted, so it waits for the operator.
  if (project.enabled && !project.window && project.polyrepo != null) {
    return `With the train on, two or more ready features are tested together in a batch that you merge, and a single ready feature waits for the Merge button on its issue page. High-priority PRs merge on their own ${project.cooldownMinutes} minutes after they are ready. Turn the train off for this project to merge each ready feature on its own.`;
  }
  if (project.window) {
    return `Ready features merge together in batches of ${project.window.size}, or after ${project.window.waitMinutes} minutes. High-priority PRs merge on their own once their checks are green, at the earliest ${project.cooldownMinutes} minutes after the approval. Cancel stops them.`;
  }
  // PAN-7368: only one PR can be judged while CI runs; a change across several repos has its window from green on.
  if (project.polyrepo != null) return `Each ready feature merges on its own ${project.cooldownMinutes} minutes after it is ready. Cancel stops it.`;
  return `Each approved feature merges on its own once its checks are green, at the earliest ${project.cooldownMinutes} minutes after the approval. Cancel stops it.`;
}

/** The queue section heading: hold projects batch everything, so their queue is what is not in a batch yet. */
export function queueHeading(mode: BoardProject['mode'], count: number): string {
  return mode === 'hold' ? `Not in a batch yet (${count})` : `Waiting to merge (${count})`;
}

/**
 * "Next batch in 12 min: 2 of 3 waiting" or "Next batch now: 3 of 3 waiting".
 * Null when nothing waits for the window.
 */
export function nextBatchLine(window: BatchWindowState | null, now: number): string | null {
  if (!window || window.waiting <= 0) return null;
  const at = window.nextBatchAt ? Date.parse(window.nextBatchAt) : NaN;
  const when = !Number.isFinite(at) || at - now <= 30_000 ? 'now' : `in ${Math.ceil((at - now) / 60_000)} min`;
  return `Next batch ${when}: ${window.waiting} of ${window.size} waiting`;
}

export function idleFooter(names: readonly string[]): string {
  return `${names.length} project${names.length === 1 ? '' : 's'} with nothing to merge: ${names.join(', ')}`;
}

// PAN-6397 FR-14: the one-line merge train on Project Home.
export const TRAIN_LINE_ON = 'Merge train on';
export const TRAIN_LINE_OFF = 'Merge train off';
export function trainLineWaiting(n: number): string {
  return '· ' + n + ' waiting to merge';
}
export const TRAIN_LINE_DETAILS = 'Details';
export const TRAIN_LINE_HIDE = 'Hide details';

export const LOADING_LINE = 'Loading the merge train…';
export const MERGE_BACKEND_UNAVAILABLE = 'Merge backend unavailable: nothing merges automatically until GitHub App credentials or gh CLI authentication are configured.';
export const NO_PROJECTS_LINE = 'No projects are registered, so there is no merge train to show.';
export const ALL_FILTERED_LINE = 'Every project is filtered out. Select a project above to see its merge train.';
export const NOTHING_TO_MERGE_LINE = 'Nothing is waiting to merge. When work passes review and checks, it lines up here.';
export const LOAD_FAILED_LINE = 'Could not load the merge train.';
export const ALL_PROJECTS_CHIP = 'All projects';
export const FILTER_LABEL = 'Show';

// ─── Car pills ────────────────────────────────────────────────────────────

/** Blocker short names for the pill ("Blocked: conflict +1"). */
export const BLOCKER_SHORT: Record<BlockerType, string> = {
  failing_checks: 'failing checks',
  merge_conflict: 'conflict',
  unresolved_conversations: 'open threads',
  changes_requested: 'changes requested',
  draft_pr: 'draft',
  not_mergeable: 'not mergeable',
};

/** Blocker labels for the expanded "Blocked by" list. */
export const BLOCKER_LABEL: Record<BlockerType, string> = {
  failing_checks: 'Failing checks',
  merge_conflict: 'Merge conflict',
  unresolved_conversations: 'Unresolved conversations',
  changes_requested: 'Changes requested',
  draft_pr: 'Draft PR',
  not_mergeable: 'Not mergeable',
};

export function blockedPill(blockers: ReadonlyArray<{ type: BlockerType }>): string {
  const first = blockers[0];
  if (!first) return 'Blocked';
  const more = blockers.length - 1;
  return `Blocked: ${BLOCKER_SHORT[first.type]}${more > 0 ? ` +${more}` : ''}`;
}

/** `4:12` for 252 s left; never negative. */
export function countdown(msLeft: number): string {
  const total = Math.max(0, Math.ceil(msLeft / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function cooldownPill(mergeAt: string | null, now: number): string {
  const at = mergeAt ? Date.parse(mergeAt) : NaN;
  return Number.isFinite(at) ? `Cooling down ${countdown(at - now)}` : 'Cooling down';
}

/** Hover text of the countdown while CI runs. */
export const CHECKS_RUN_TITLE = 'Its checks still run. It merges once they are green and this time is over.';

export function mergingPill(step: MergeStepKey | null): string {
  const index = step ? MERGE_STEPS.findIndex((s) => s.key === step) : -1;
  return index >= 0 ? `Merging · step ${index + 1} of ${MERGE_STEPS.length}` : 'Merging';
}

/** "Waits for 20 checks of #7227": the server's note as a sentence start. */
export function waitingPill(note: string): string {
  return note.charAt(0).toUpperCase() + note.slice(1);
}

export const FAILED_PILL = 'Last merge failed';
export const HELD_PILL = 'Waiting for batch';
export const READY_PILL = 'Ready';

/** PAN-7352: `by` is `operator`, or the id of the conversation or agent that cancelled. */
export function autoMergeCancelledLine(by: string): string {
  return `Auto-merge cancelled by ${by === 'operator' ? 'the operator' : by}`;
}
export const SCHEDULE_AGAIN_LABEL = 'Schedule again';

// ─── Step tracker ─────────────────────────────────────────────────────────

/** The nine merge steps (the pre-Cut AwaitingMergePage tracker). */
export const MERGE_STEPS: ReadonlyArray<{ key: MergeStepKey; label: string }> = [
  { key: 'queued', label: 'Queued in merge queue' },
  { key: 'validating-pr', label: 'Validating PR state' },
  { key: 'preparing-work-agent', label: 'Preparing work agent' },
  { key: 'rebasing', label: 'Rebasing onto main' },
  { key: 'stripping-planning', label: 'Stripping .planning/ artifacts' },
  { key: 'verifying', label: 'Post-rebase verification' },
  { key: 'reporting-statuses', label: 'Reporting commit statuses' },
  { key: 'squash-merging', label: 'Squash merge via forge' },
  { key: 'post-merge-cleanup', label: 'Post-merge cleanup' },
];

// ─── Car rows ─────────────────────────────────────────────────────────────

export function readyAgo(readyAt: string | null, now: number): string | null {
  const ago = formatAgo(readyAt, now);
  return ago ? `ready ${ago}` : null;
}

export const MERGE_POLICY_LABEL = 'Merge policy';
export const BLOCKED_BY_LABEL = 'Blocked by';
export const UAT_NOTES_LABEL = 'Reviewer UAT notes';

/** R3 / D2: merging a live-batch member alone voids its batch. */
export function mergeAloneConfirm(issueId: string, batchName: string): ConfirmCopy {
  return {
    title: `Merge ${issueId} alone?`,
    message: `Merge ${issueId} alone? This voids batch ${shortName(batchName)}; its other members wait for the next batch.`,
    confirmLabel: `Merge ${issueId} alone`,
    variant: 'destructive',
  };
}

export function mergeCarConfirm(issueId: string, projectName: string): ConfirmCopy {
  return {
    title: `Merge ${issueId} to main?`,
    message: `Merges ${issueId} to main in ${projectName} now, without waiting. The merge gate re-checks approval, checks and mergeability first.`,
    confirmLabel: `Merge ${issueId} to main`,
    focusCancel: true,
  };
}

export function retryCarConfirm(issueId: string): ConfirmCopy {
  return {
    title: `Retry the merge of ${issueId}?`,
    message: `Runs the merge of ${issueId} to main again. The merge gate re-checks approval, checks and mergeability first.`,
    confirmLabel: `Retry merge of ${issueId}`,
    focusCancel: true,
  };
}

// ─── Strike lane ──────────────────────────────────────────────────────────

export function strikeLaneHeading(count: number): string {
  return `Strike PRs (${count}) · front of the train`;
}

export const STRIKE_PILL: Record<StrikeState, string> = {
  'checks-pending': 'Checks running',
  reviewing: 'Bot review running',
  flagged: 'Flagged by review',
  'waiting-uat': 'Waits for UAT',
  queued: 'Merging next',
  merging: 'Merging',
  failed: 'Last merge failed',
  blocked: 'Blocked',
  ready: 'Approved',
};

export const STRIKE_REVIEW_CONFIRM: ConfirmCopy = {
  title: 'Merge without the bot review?',
  message: 'Merge without the bot review? The strike merges to main now, before its expedited review finishes.',
  confirmLabel: 'Merge without review',
  variant: 'destructive',
};

export function strikeMergeConfirm(issueId: string, prNumber: number): ConfirmCopy {
  return {
    title: `Merge strike ${issueId} to main?`,
    message: `Merges strike PR #${prNumber} for ${issueId} to main now. The merge gate re-checks checks and mergeability first.`,
    confirmLabel: `Merge ${issueId} to main`,
    focusCancel: true,
  };
}

// ─── Batches ──────────────────────────────────────────────────────────────

/** The status badge text of a batch card. */
export function batchStatusText(gen: Pick<UatGenerationPayload, 'status' | 'shipStatus' | 'versionSyncConfigured'>): string {
  switch (gen.status) {
    case 'ready': return 'ready to test';
    case 'assembling': return 'assembling';
    case 'superseded': return 'superseded';
    case 'invalidated': return 'voided';
    case 'failed': return 'assembly failed';
    case 'promoted': {
      // PAN-5364 D6: without version sync there is no version to ship, so the merge is the whole outcome.
      if (gen.versionSyncConfigured !== true) return 'merged';
      const version = gen.shipStatus?.status === 'passed' ? gen.shipStatus.version : undefined;
      return version ? `merged · v${version} shipped` : 'merged · version not shipped';
    }
    default: return gen.status;
  }
}

/** FR-5 (PAN-5364): "merged to main · 8ed9e9e · 6m ago". */
export function outcomeLine(gen: Pick<UatGenerationPayload, 'repos' | 'updatedAt'>, mergedAt: string | null, now: number): string {
  const merged = (gen.repos ?? []).filter((repo) => repo.mergeSha);
  const head = merged.length === 1
    ? `merged to ${merged[0]!.targetBranch} · ${merged[0]!.mergeSha!.slice(0, 7)}`
    : merged.length > 1
      ? `merged · ${merged.map((repo) => `${repo.repoKey}@${repo.mergeSha!.slice(0, 7)}`).join(' · ')}`
      : 'merged to main';
  const ago = formatAgo(mergedAt ?? gen.updatedAt, now);
  return ago ? `${head} · ${ago}` : head;
}

/** FR-6 (PAN-5364): the line naming the rebuilds the outcome's merge voided. */
export function foldedRebuildsLine(names: readonly string[]): string {
  const n = names.length;
  return `${n} rebuild${n === 1 ? '' : 's'} voided when this merged: ${names.map(shortName).join(', ')}`;
}

/** FR-8 (PAN-5364): one row for a run of identical voided rebuilds; `gens` newest first. */
export function identicalRunLine(gens: readonly { name: string }[]): string {
  const first = gens[0];
  const last = gens[gens.length - 1];
  if (!first || !last) return '';
  return `${gens.length} rebuilds voided, ${shortName(last.name)} to ${shortName(first.name)}, same members`;
}

/** FR-7 (PAN-5364): the toggle line over voided batches whose features all merged later. */
export function coveredVoidedLine(n: number): string {
  return `${n} voided batch${n === 1 ? '' : 'es'} whose features all merged later`;
}

/** FR-9 (PAN-5364): reveal the older rows past the first three. */
export function showMoreOlderLabel(n: number): string {
  return `show ${n} more`;
}

export const SHOW_FEWER_OLDER_LABEL = 'show fewer';

/** The one-word status an older batch row names. */
export function olderBatchStatus(status: UatGenerationPayload['status']): string {
  switch (status) {
    case 'invalidated': return 'voided';
    case 'promoted': return 'merged';
    case 'failed': return 'assembly failed';
    default: return status;
  }
}

export const SHOW_LABEL = 'show';
export const HIDE_LABEL = 'hide';
export const HIDE_OLDER_LABEL = 'hide older batch';

export function builtAgo(createdAt: string, now: number): string | null {
  const ago = formatAgo(createdAt, now);
  return ago ? `built ${ago}` : null;
}

export function resolvedLine(resolutions: UatGenerationPayload['resolutions']): string {
  const n = resolutions.length;
  const detail = resolutions.map((r) => `${r.issueIds.join(' ↔ ')} · ${r.files.join(', ')} @ ${r.commitSha.slice(0, 7)}`).join('; ');
  return `✓ ${n} conflict${n === 1 ? '' : 's'} resolved in batch: ${detail}`;
}

export function mergeBatchLabel(memberCount: number): string {
  return `Merge batch (${memberCount}) to main`;
}

export const MERGE_BATCH_CONFIRM_NOTE = 'Lands exactly the tree you tested.';
export const REBUILD_LABEL = 'Rebuild';
export const SHIP_VERSION_LABEL = 'Ship version';
export const OPEN_UAT_LABEL = 'Open UAT';
export const START_UAT_LABEL = 'Start & open';
export const MERGE_ALONE_LABEL = 'Merge alone…';

export function whatToUatLabel(count: number): string {
  return `What to UAT (${count})`;
}

export const PLAN_NOT_FOUND_LINE = 'Plan not found: no acceptance criteria. Exercise the feature described above.';
export const NO_UAT_STEPS_LINE = 'No UAT steps in the plan. Exercise the feature described above.';

/** WI-9: promote refused because the batch's UAT stack is not running. */
export const STACK_UNHEALTHY_MERGE_ANYWAY = 'Merge anyway…';
export const STACK_OVERRIDE_REASON_LABEL = 'Why merge without a healthy UAT stack?';
export const STACK_OVERRIDE_REASON_REQUIRED = 'A reason is required to merge without a healthy UAT stack.';
export const STACK_OVERRIDE_SUBMIT = 'Merge with this reason';
/**
 * PAN-5680: how long the batch card waits for a merge answer. The server
 * bounds its member reads to a minute; the publish itself (trial merges and
 * pushes across every repo) can take a few more.
 */
export const BATCH_MERGE_WAIT_MS = 5 * 60_000;
export const BATCH_MERGE_NO_ANSWER =
  'No answer from the server after 5 minutes. The merge may still be running; this card updates when it lands.';

// ─── Recent merges ────────────────────────────────────────────────────────

export function recentSummary(recent: readonly RecentMerge[], now: number): string | null {
  const last = recent[0];
  if (!last) return null;
  const ago = formatAgo(last.mergedAt, now);
  return `${last.issueIds.join(', ')}${ago ? ` · ${ago}` : ''}`;
}

export const LAST_MERGED_LABEL = 'Last merged:';

export function showRecentLabel(count: number): string {
  return `show ${count}`;
}

export const HIDE_RECENT_LABEL = 'hide';

export function recentVia(merge: RecentMerge): string {
  switch (merge.via) {
    case 'auto-merge': return 'auto-merge';
    case 'batch': return `batch ${merge.batchName ? shortName(merge.batchName) : ''}${merge.version ? ` · v${merge.version}` : ''}`.trim();
    case 'overdeck': return 'Overdeck';
    case 'outside-train': return 'outside the train';
  }
}

// ─── Policy toggle ────────────────────────────────────────────────────────

export const POLICY_READ_ONLY_TITLE = 'Set the auto-merge / hold-for-uat label in the tracker';
export const POLICY_DEFAULT_MARKER = 'default';

// ─── Time ─────────────────────────────────────────────────────────────────

/** `22m ago`, `3h ago`, `2d ago`, `just now`; null when unreadable. */
export function formatAgo(iso: string | null | undefined, now: number): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}
