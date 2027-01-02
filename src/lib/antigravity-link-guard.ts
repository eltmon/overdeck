/**
 * Rule R3 for Antigravity's Google sign-in (PAN-6434 D11): Google's terms do not
 * allow sharing one person's sign-in with another person's agents.
 *
 * Overdeck has no verified "same owner" fact on a machine link yet, so it refuses the operator's
 * own machines too. While this machine runs
 * Antigravity on Google sign-in, every launch path a linked machine can reach refuses work
 * that would run the `antigravity` harness here. The guard runs before anything is created,
 * so it never races the ACP host. With `antigravity_auth: api-key` or `agent-platform`,
 * linked machines may start Antigravity work again.
 *
 * Order (D11):
 *   1. This machine's resolved method is not `google-sign-in` → allow (nothing else runs).
 *      A status that cannot be read is treated as possibly signed in (fail closed).
 *   2. An explicit harness `antigravity` → refuse.
 *   3. Resolve the model and harness the launch path itself would use, then refuse when the
 *      harness is `antigravity`:
 *      - issue start: what `spawnAgent` staffs. A request model skips tier staffing (as in
 *        `resolveSingleWorkTierSpawnParams`); otherwise the workspace plan's single-work tier
 *        supplies the model and harness, else the routed `work` model. Without a readable
 *        workspace plan and with no request model, staffing cannot be known yet (the start
 *        creates the workspace), so the launch is refused.
 *      - worker and lane: the request model, else the routed role model.
 *      - conversation: no model launches `claude-code` (`resolveAllowedHarness`), so it allows.
 *      - resume and switch-model: see `linkedConversationRefusal`.
 *   4. Model or harness resolution throws → refuse (fail closed).
 */
import { resolveRoutedSpawnModel } from './agents/recovery.js';
import type { Role } from './agents/role.js';
import { resolveSingleWorkTierSpawnParams } from './agents/spawn-prep.js';
import { readAntigravityAuthStatus, type AntigravityAuthMethod } from './antigravity-auth.js';
import { resolveHarness } from './harness-resolve.js';
import { resolveConversationKey } from './overdeck/conversation-reads.js';
import type { RuntimeName } from './runtimes/types.js';
import { readWorkspacePlanSync } from './xbrief/io.js';

export const ANTIGRAVITY_LINKED_SIGN_IN_REFUSED =
  "This machine runs Antigravity on its owner's Google sign-in, which Overdeck never uses for work started from another machine. " +
  'Start this work on your own machine, or set models.providers.google.antigravity_auth: api-key on this machine.';
export const ANTIGRAVITY_LINKED_SIGN_IN_CODE = 'antigravity-sign-in-local-only';

export interface LinkedLaunch {
  readonly harness?: string;
  readonly model?: string;
  readonly role?: Role;
  readonly issueId?: string;
  /** Issue start only: the issue's workspace on this machine, whose plan staffs the work agent. */
  readonly workspace?: string;
  readonly door: 'conversation' | 'worker' | 'issue' | 'lane' | 'switch-model' | 'resume';
}

/** The single-work tier staffing `spawnAgent` applies; `planFound` false when no plan is readable. */
export interface WorkStaffing {
  readonly planFound: boolean;
  readonly model?: string;
  readonly harness?: string;
}

export interface LinkGuardDeps {
  readonly readStatus: () => Promise<{ ready: boolean; method: AntigravityAuthMethod | null }>;
  readonly resolveHarness: (input: { explicit?: RuntimeName; role?: Role; model: string }) => Promise<string>;
  readonly resolveRoutedSpawnModel: (input: { role: Role; issueId: string }) => string;
  readonly resolveWorkStaffing: (input: { workspace: string; model?: string; issueId: string }) => WorkStaffing;
}

function defaultWorkStaffing(input: { workspace: string; model?: string; issueId: string }): WorkStaffing {
  if (!readWorkspacePlanSync(input.workspace)) return { planFound: false };
  const params = resolveSingleWorkTierSpawnParams(input.workspace, input.model, `work:${input.issueId}`);
  return { planFound: true, ...(params.model ? { model: params.model } : {}), ...(params.harness ? { harness: params.harness } : {}) };
}

const defaultDeps: LinkGuardDeps = {
  readStatus: () => readAntigravityAuthStatus(),
  resolveHarness,
  resolveRoutedSpawnModel,
  resolveWorkStaffing: defaultWorkStaffing,
};

/** The model and explicit harness the launch path would use; null when it launches `claude-code` with no model. */
function launchTarget(launch: LinkedLaunch, deps: LinkGuardDeps): { model: string; harness?: string } | null {
  let model = launch.model;
  let harness = launch.harness;
  if (launch.door === 'issue' && launch.workspace && launch.issueId) {
    const staffing = deps.resolveWorkStaffing({ workspace: launch.workspace, ...(model ? { model } : {}), issueId: launch.issueId });
    if (!staffing.planFound && !model) throw new Error(`no readable plan in ${launch.workspace} to staff the work agent from`);
    model = staffing.model ?? model;
    harness = harness ?? staffing.harness;
  }
  if (!model && launch.door === 'conversation') return null;
  if (!model) {
    if (!launch.role || !launch.issueId) throw new Error(`cannot resolve the model for a ${launch.door} launch without a role and issue`);
    model = deps.resolveRoutedSpawnModel({ role: launch.role, issueId: launch.issueId });
  }
  return { model, ...(harness ? { harness } : {}) };
}

async function mayBeSignedIn(deps: LinkGuardDeps): Promise<boolean> {
  try {
    return (await deps.readStatus()).method === 'google-sign-in';
  } catch {
    return true;
  }
}

/** The refusal message when `launch` would run on this machine's Google sign-in, else null. */
export async function linkedAntigravitySignInRefusal(
  launch: LinkedLaunch,
  deps: LinkGuardDeps = defaultDeps,
): Promise<string | null> {
  if (!await mayBeSignedIn(deps)) return null;
  if (launch.harness === 'antigravity') return ANTIGRAVITY_LINKED_SIGN_IN_REFUSED;
  try {
    const target = launchTarget(launch, deps);
    if (!target) return null;
    if (target.harness === 'antigravity') return ANTIGRAVITY_LINKED_SIGN_IN_REFUSED;
    const harness = await deps.resolveHarness({
      ...(target.harness ? { explicit: target.harness as RuntimeName } : {}),
      ...(launch.role ? { role: launch.role } : {}),
      model: target.model,
    });
    return harness === 'antigravity' ? ANTIGRAVITY_LINKED_SIGN_IN_REFUSED : null;
  } catch {
    return ANTIGRAVITY_LINKED_SIGN_IN_REFUSED;
  }
}

function bodyString(body: unknown, key: string): string | undefined {
  const value = body && typeof body === 'object' ? (body as Record<string, unknown>)[key] : undefined;
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * R3 for a linked machine's `switch-model` or `resume` request on an existing conversation.
 * switch-model checks the requested harness and model; resume checks the conversation's
 * stored harness. Both fall back to the stored harness and model, as the handlers do: a
 * switch-model body without a harness keeps the conversation's harness, so an Antigravity
 * conversation cannot be switched past the guard, and a known non-Antigravity conversation
 * is not refused only because the request named no model.
 */
export async function linkedConversationRefusal(
  name: string,
  body: unknown,
  door: 'switch-model' | 'resume',
  options: { lookup?: (key: string) => { harness: string | null; model: string | null } | null; guard?: typeof linkedAntigravitySignInRefusal } = {},
): Promise<string | null> {
  const row = (options.lookup ?? resolveConversationKey)(name);
  const harness = (door === 'switch-model' ? bodyString(body, 'harness') : undefined) ?? row?.harness ?? undefined;
  const model = (door === 'switch-model' ? bodyString(body, 'model') : undefined) ?? row?.model ?? undefined;
  // No model anywhere: the handler keeps (or sets) this non-Antigravity harness, so nothing can run on the sign-in.
  if (!model && harness && harness !== 'antigravity') return null;
  return (options.guard ?? linkedAntigravitySignInRefusal)({ door, ...(harness ? { harness } : {}), ...(model ? { model } : {}) });
}
