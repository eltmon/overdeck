/**
 * PAN-5966: the operator's void verb for a UAT generation (batch).
 *
 * Voiding is a manual escape hatch, distinct from the reconciler's staleness
 * invalidation: the operator says "this batch must not merge", and nothing in
 * the system ever calls it on its own. It is reached only through
 * `POST /api/merge-train/generations/:name/void` (operator only: the route
 * keeps the `admin` default, no row in route-scopes.ts) and `pan merge void`.
 *
 * A void flips a `ready` or `superseded` row to `invalidated`, stores the
 * operator's reason as the row's status reason, tears down its UAT stack, and
 * journals the action as an activity entry. It never touches git: the
 * reconciler's next tick reaps the generation's `uat-*` worktree and `uat/*`
 * branches, the same cleanup every terminal generation gets, whether the
 * merge train is on or off. An `assembling` row is refused, because the
 * engine's own final write would overwrite the void, and so is a row a
 * promote is merging (`isUatGenerationPromoting`), whose final `promoted`
 * write would. PAN-5995: a partially promoted row (a repo already landed,
 * `isUatGenerationPartiallyPromoted`) is refused too, even after a restart;
 * its promote is resumed, not voided. The operator's one other exit is
 * `abandonPartial` (`pan merge void <gen> --abandon-partial --reason <text>`),
 * which needs a reason: it journals which repos landed and which did not
 * FIRST, refusing (503, nothing changed) when that write fails, then
 * invalidates the row, keeps every landed repo's merge and `promoted_at` stamp, and
 * lets cleanup reap the batch's `uat/*` branches and worktrees. It never
 * touches a target branch. Voiding an already-invalidated row
 * succeeds without writing anything (`alreadyVoided`), so a retry after a
 * lost answer is safe. The
 * journal entry is written before the stack teardown, which can take minutes.
 */
import { emitActivityEntryDurable } from '../../../lib/activity-logger.js';
import {
  isUatGenerationPartiallyPromoted,
  isUatGenerationPromoting,
  PARTIALLY_PROMOTED_REASON,
} from '../../../lib/cloister/uat-promote-inflight.js';
import { teardownUatStack } from '../../../lib/cloister/uat-stack.js';
import {
  getUatGeneration,
  updateUatGeneration,
  type UatGeneration,
} from '../../../lib/overdeck/merge-sync.js';

/** How long a void waits for the stack teardown before it answers anyway. */
export const VOID_TEARDOWN_DEADLINE_MS = 120_000;

const VOIDABLE: readonly UatGeneration['status'][] = ['ready', 'superseded'];

export interface VoidUatGenerationDeps {
  get(name: string): UatGeneration | null;
  update(name: string, patch: Pick<UatGeneration, 'status' | 'statusReason'>): void;
  teardownStack(gen: UatGeneration): Promise<void>;
  journal(entry: { message: string; details: string }): Promise<void>;
  log(msg: string): void;
}

function defaultDeps(): VoidUatGenerationDeps {
  return {
    get: (name) => getUatGeneration(name),
    update: (name, patch) => updateUatGeneration(name, patch),
    teardownStack: (gen) => teardownUatStack(gen),
    journal: ({ message, details }) => emitActivityEntryDurable({
      source: 'dashboard',
      level: 'warn',
      audience: 'diagnostic',
      message,
      details,
      link: '/flywheel',
    }),
    log: (msg) => console.log(msg),
  };
}

async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`did not finish within ${Math.round(ms / 1000)} s`)), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export interface VoidUatGenerationResult {
  status: number;
  body:
    | { voided: string; statusReason: string; stackTeardown: 'done' | 'failed' | 'skipped'; alreadyVoided?: true; abandoned?: true }
    | { error: string };
}

export async function voidUatGeneration(
  name: string,
  reason: string,
  deps: VoidUatGenerationDeps = defaultDeps(),
  options: { abandonPartial?: boolean } = {},
): Promise<VoidUatGenerationResult> {
  const gen = deps.get(name);
  if (!gen) return { status: 404, body: { error: `No UAT generation named ${name}` } };
  if (gen.status === 'assembling') {
    return { status: 409, body: { error: `${name} is still assembling; void it once assembly finishes` } };
  }
  if (gen.status === 'invalidated') {
    return {
      status: 200,
      body: { voided: name, statusReason: gen.statusReason ?? 'invalidated', stackTeardown: 'skipped', alreadyVoided: true },
    };
  }
  if (isUatGenerationPromoting(name)) {
    return { status: 409, body: { error: `${name} is being merged to main right now; it cannot be voided` } };
  }
  // PAN-5995: some repos already landed; a plain void would strand the rest.
  const partial = isUatGenerationPartiallyPromoted(gen);
  const trimmed = reason.trim();
  if (partial && !options.abandonPartial) {
    return {
      status: 409,
      body: {
        error: `${name} is ${PARTIALLY_PROMOTED_REASON}: some member repos already landed, so it cannot be voided. `
          + 'Resume the promote (Merge batch) to land the rest. If it cannot be resumed, abandon it with '
          + `\`pan merge void ${name} --abandon-partial --reason <text>\`: landed repos keep their merges.`,
      },
    };
  }
  if (partial && !trimmed) {
    return { status: 400, body: { error: `abandoning partially promoted ${name} needs a reason (--reason <text>)` } };
  }
  if (!VOIDABLE.includes(gen.status)) {
    return { status: 409, body: { error: `${name} is already ${gen.status}; only a ready or superseded batch can be voided` } };
  }

  const landedKeys = (gen.repos ?? []).filter((r) => r.promotedAt).map((r) => `${r.repoKey}@${(r.mergeSha ?? 'landed').slice(0, 9)}`);
  const pendingKeys = (gen.repos ?? []).filter((r) => !r.promotedAt).map((r) => r.repoKey);
  const statusReason = partial
    ? `abandoned by the operator while partially promoted (landed: ${landedKeys.join(', ')}; not landed: ${pendingKeys.join(', ') || 'none'}): ${trimmed}`
    : trimmed ? `voided by the operator: ${trimmed}` : 'voided by the operator';
  const members = gen.members.map((m) => m.issueId).join(', ') || 'no members';
  if (partial) {
    // PAN-5995: an abandon is journaled first, and refused if that write fails:
    // it is the only record that the landed repos were left as they are.
    try {
      await deps.journal({
        message: `Operator abandoned partially promoted UAT batch ${name}`,
        details: `${statusReason}. Was ${gen.status}; members: ${members}. The landed repos keep their merges; nothing is reverted. `
          + 'The next merge-train tick removes its uat-* worktrees and uat/* branches, and new batches may assemble again.',
      });
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      deps.log(`[uat-void] ${name}: abandon refused, journal entry failed: ${why}`);
      return { status: 503, body: { error: `${name} was not abandoned: the activity journal could not be written (${why}); nothing changed, retry once it is back` } };
    }
  }
  deps.update(name, { status: 'invalidated', statusReason });
  deps.log(`[uat-void] ${name} ${partial ? 'abandoned' : 'voided'} (was ${gen.status}): ${statusReason}`);

  if (!partial) {
    await deps.journal({
      message: `Operator voided UAT batch ${name}`,
      details: `${statusReason}. Was ${gen.status}; members: ${members}. The next merge-train tick removes its uat-* worktree and uat/* branches.`,
    }).catch((err) => {
      deps.log(`[uat-void] ${name}: journal entry failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  let stackTeardown: 'done' | 'failed' = 'done';
  await withDeadline(deps.teardownStack(gen), VOID_TEARDOWN_DEADLINE_MS).catch((err) => {
    stackTeardown = 'failed';
    deps.log(`[uat-void] ${name}: stack teardown failed (cleanup retries it): ${err instanceof Error ? err.message : String(err)}`);
  });

  return { status: 200, body: { voided: name, statusReason, stackTeardown, ...(partial ? { abandoned: true as const } : {}) } };
}
