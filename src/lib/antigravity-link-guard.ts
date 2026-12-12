/**
 * Rule R3 for Antigravity's Google sign-in (PAN-6434 D11): one operator's sign-in is never
 * used for another person's agents.
 *
 * Overdeck has no verified "same owner" fact on a machine link, so while this machine runs
 * Antigravity on Google sign-in, every launch path a linked machine can reach refuses work
 * that would run the `antigravity` harness here. The guard runs before anything is created,
 * so it never races the ACP host. With `antigravity_auth: api-key` or `agent-platform`,
 * linked machines may start Antigravity work again.
 *
 * Order (D11):
 *   1. This machine's resolved method is not `google-sign-in` → allow (nothing else runs).
 *      A status that cannot be read is treated as possibly signed in (fail closed).
 *   2. An explicit harness `antigravity` → refuse.
 *   3. Resolve the effective harness from the model (the launch's model, else the routed
 *      role model for worker/issue/lane doors, else the default conversation model) →
 *      `antigravity` refuses, any other harness allows.
 *   4. Model or harness resolution throws → refuse (fail closed).
 */
import { resolveRoutedSpawnModel } from './agents/recovery.js';
import type { Role } from './agents/role.js';
import { readAntigravityAuthStatus, type AntigravityAuthMethod } from './antigravity-auth.js';
import { loadConfigNoMigration } from './config-yaml.js';
import { resolveHarness } from './harness-resolve.js';
import { resolveConversationKey } from './overdeck/conversation-reads.js';
import type { RuntimeName } from './runtimes/types.js';

export const ANTIGRAVITY_LINKED_SIGN_IN_REFUSED =
  "This machine runs Antigravity on its owner's Google sign-in, which Overdeck never uses for work started from another machine. " +
  'Start this work on your own machine, or set models.providers.google.antigravity_auth: api-key on this machine.';
export const ANTIGRAVITY_LINKED_SIGN_IN_CODE = 'antigravity-sign-in-local-only';

export interface LinkedLaunch {
  readonly harness?: string;
  readonly model?: string;
  readonly role?: Role;
  readonly issueId?: string;
  readonly door: 'conversation' | 'worker' | 'issue' | 'lane' | 'switch-model' | 'resume';
}

export interface LinkGuardDeps {
  readonly readStatus: () => Promise<{ ready: boolean; method: AntigravityAuthMethod | null }>;
  readonly resolveHarness: (input: { explicit?: RuntimeName; role?: Role; model: string }) => Promise<string>;
  readonly resolveRoutedSpawnModel: (input: { role: Role; issueId: string }) => string;
  readonly defaultConversationModel: () => Promise<string | undefined>;
}

const defaultDeps: LinkGuardDeps = {
  readStatus: () => readAntigravityAuthStatus(),
  resolveHarness,
  resolveRoutedSpawnModel,
  defaultConversationModel: async () => (await loadConfigNoMigration()).config.defaultConversationModel,
};

async function launchModel(launch: LinkedLaunch, deps: LinkGuardDeps): Promise<string> {
  if (launch.model) return launch.model;
  if (launch.door === 'conversation') {
    const model = await deps.defaultConversationModel();
    if (!model) throw new Error('no default conversation model configured');
    return model;
  }
  if (!launch.role || !launch.issueId) throw new Error(`cannot resolve the model for a ${launch.door} launch without a role and issue`);
  return deps.resolveRoutedSpawnModel({ role: launch.role, issueId: launch.issueId });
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
    const model = await launchModel(launch, deps);
    const harness = await deps.resolveHarness({
      ...(launch.harness ? { explicit: launch.harness as RuntimeName } : {}),
      ...(launch.role ? { role: launch.role } : {}),
      model,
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
  return (options.guard ?? linkedAntigravitySignInRefusal)({ door, ...(harness ? { harness } : {}), ...(model ? { model } : {}) });
}
