/**
 * The Rally delegation service (PAN-6509 WI-8 and WI-9, FR-1, FR-2, FR-3, NFR-1).
 *
 * Progress updates (WI-8). For each active Rally run, `rallyUpdates` compares the issue's derived
 * state with the marks stored on the run and returns the posts the discussion still needs, in
 * order: a new pull request, the start of a "needs a person" episode, ready to merge, and one final
 * result. Few posts (D-12): no plan, step or keepalive posts, and never question text (D-11),
 * because a discussion is visible to the whole Rally project.
 *
 * `postRallyUpdates` posts each update, then stores its mark. An update that fails to post stops
 * that run's pass and is tried again next time, at most 20 times in this process; then its mark is
 * stored as if posted. If Overdeck stops between Rally accepting a post and the mark being stored,
 * that post can appear twice.
 *
 * Log lines are `[rally-delegation] <issue id> <update> <outcome>`: never text, names or keys.
 */
import type { DerivedIssueState, DerivedPrState } from '@overdeck/contracts';

import { escapeHtml, rallyIssueLink, type RallyPort } from './factory-rally.js';
import type { RallyDelegationStore, RallyRun } from './rally-delegations.js';

/** An update that fails this many times in one process is given up and its mark stored. */
export const RALLY_UPDATE_MAX_ATTEMPTS = 20;

const UNFINISHED = new Set(['backlog', 'parked', 'planned', 'working', 'in-review', 'changes-requested', 'ready']);

export interface RallyUpdate {
  /** Names the update for the attempt counter and logs. */
  readonly key: string;
  /** The post, or null for a mark-only update. */
  readonly html: string | null;
  /** The run after the update is settled. */
  readonly change: (run: RallyRun) => RallyRun;
  /** Ends the run once the update is settled. */
  readonly finish: boolean;
}

type PrLike = Pick<DerivedPrState, 'url' | 'number'>;

function prLink(pr: PrLike): string {
  const label = pr.url.includes('/-/merge_requests/') ? `Merge request !${pr.number}` : `Pull request #${pr.number}`;
  return `<a href="${escapeHtml(pr.url)}">${label}</a>`;
}

function withKey(run: RallyRun, key: string): RallyRun {
  return run.keys.includes(key) ? run : { ...run, keys: [...run.keys, key] };
}

/** The posts and marks a run still needs for `derived`. Pure. */
export function rallyUpdates(run: RallyRun, derived: DerivedIssueState | null, issueUrl: string): RallyUpdate[] {
  if (derived === null || run.state !== 'active') return [];
  const id = escapeHtml(run.issueId);
  const link = rallyIssueLink(run.issueId, issueUrl);
  const pr = derived.pr ?? null;
  const updates: RallyUpdate[] = [];

  if (pr !== null) {
    const key = `pr:${pr.url}`;
    if (!run.keys.includes(key)) {
      updates.push({ key, html: `${prLink(pr)} is open for ${id}.`, change: (r) => withKey(r, key), finish: false });
    }
  }

  const needsYou = derived.attention === 'needs-you';
  if (needsYou && !run.attentionOpen) {
    updates.push({
      key: 'attention:open',
      html: `${id} needs a person. Answer in Overdeck. ${link}`,
      change: (r) => ({ ...r, attentionOpen: true }),
      finish: false,
    });
  } else if (!needsYou && run.attentionOpen) {
    updates.push({ key: 'attention:closed', html: null, change: (r) => ({ ...r, attentionOpen: false }), finish: false });
  }

  if (derived.state === 'ready') {
    const key = `ready:${pr?.url ?? ''}`;
    if (!run.keys.includes(key)) {
      updates.push({
        key,
        html: `${id} passed review and checks and is ready to merge. ${link}`,
        change: (r) => withKey(r, key),
        finish: false,
      });
    }
  }

  const state = derived.state;
  if (state !== run.lastState) {
    const terminal = state === 'merged' || state === 'closed';
    const sawUnfinished = run.lastState !== null && UNFINISHED.has(run.lastState);
    const setState = (r: RallyRun): RallyRun => ({ ...r, lastState: state });
    if (terminal && sawUnfinished) {
      const merged = state === 'merged' || pr?.merged === true;
      const html = merged
        ? pr !== null
          ? `${id} is done. ${prLink(pr)} is merged.`
          : `${id} is done.`
        : `${id} was closed without a merge. Overdeck will not post more updates here.`;
      updates.push({ key: 'terminal', html, change: setState, finish: true });
    } else {
      // A run first seen merged or closed posts no result and ends quietly; any other change is a mark.
      updates.push({ key: `state:${state}`, html: null, change: setState, finish: terminal });
    }
  }
  return updates;
}

export interface RallyUpdateDeps {
  readonly port: Pick<RallyPort, 'addPost'>;
  readonly store: Pick<RallyDelegationStore, 'updateRun' | 'finishRun' | 'addOwnPost'>;
  now(): number;
  log(line: string): void;
}

/** Posts a run's updates in order and stores each mark; keeps the failure count per update across passes. */
export class RallyUpdatePoster {
  private readonly attempts = new Map<string, number>();

  constructor(private readonly deps: RallyUpdateDeps) {}

  async post(run: RallyRun, updates: readonly RallyUpdate[]): Promise<void> {
    const { deps } = this;
    const note = (key: string, outcome: string): void => deps.log(`[rally-delegation] ${run.issueId} ${key.split(':')[0]} ${outcome}`);
    for (const update of updates) {
      const attemptKey = `${run.runId}|${update.key}`;
      if (update.html !== null) {
        try {
          const postId = await deps.port.addPost(run.artifactRef, update.html);
          this.attempts.delete(attemptKey);
          await deps.store.addOwnPost(postId).catch(() => note(update.key, 'own_post_unrecorded'));
          note(update.key, 'posted');
        } catch {
          const tries = (this.attempts.get(attemptKey) ?? 0) + 1;
          if (tries < RALLY_UPDATE_MAX_ATTEMPTS) {
            this.attempts.set(attemptKey, tries);
            if (tries === 1) note(update.key, 'retry');
            return;
          }
          this.attempts.delete(attemptKey);
          note(update.key, 'gave_up');
        }
      }
      try {
        await deps.store.updateRun(run.issueId, run.runId, deps.now(), update.change);
        if (update.finish) await deps.store.finishRun(run.issueId, run.runId, deps.now());
      } catch {
        note(update.key, 'store_failed');
        return;
      }
      if (update.finish) return;
    }
  }
}
