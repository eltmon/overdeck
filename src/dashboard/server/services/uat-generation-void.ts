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
 * engine's own final write would overwrite the void.
 */
import { emitActivityEntryDurable } from '../../../lib/activity-logger.js';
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
  body: { voided: string; statusReason: string; stackTeardown: 'done' | 'failed' } | { error: string };
}

export async function voidUatGeneration(
  name: string,
  reason: string,
  deps: VoidUatGenerationDeps = defaultDeps(),
): Promise<VoidUatGenerationResult> {
  const gen = deps.get(name);
  if (!gen) return { status: 404, body: { error: `No UAT generation named ${name}` } };
  if (gen.status === 'assembling') {
    return { status: 409, body: { error: `${name} is still assembling; void it once assembly finishes` } };
  }
  if (!VOIDABLE.includes(gen.status)) {
    return { status: 409, body: { error: `${name} is already ${gen.status}; only a ready or superseded batch can be voided` } };
  }

  const trimmed = reason.trim();
  const statusReason = trimmed ? `voided by the operator: ${trimmed}` : 'voided by the operator';
  deps.update(name, { status: 'invalidated', statusReason });
  deps.log(`[uat-void] ${name} voided (was ${gen.status}): ${statusReason}`);

  let stackTeardown: 'done' | 'failed' = 'done';
  await withDeadline(deps.teardownStack(gen), VOID_TEARDOWN_DEADLINE_MS).catch((err) => {
    stackTeardown = 'failed';
    deps.log(`[uat-void] ${name}: stack teardown failed (cleanup retries it): ${err instanceof Error ? err.message : String(err)}`);
  });

  const members = gen.members.map((m) => m.issueId).join(', ') || 'no members';
  await deps.journal({
    message: `Operator voided UAT batch ${name}`,
    details: `${statusReason}. Was ${gen.status}; members: ${members}. The next merge-train tick removes its uat-* worktree and uat/* branches.`,
  }).catch((err) => {
    deps.log(`[uat-void] ${name}: journal entry failed: ${err instanceof Error ? err.message : String(err)}`);
  });

  return { status: 200, body: { voided: name, statusReason, stackTeardown } };
}
