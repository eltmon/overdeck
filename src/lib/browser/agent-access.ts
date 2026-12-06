/**
 * Agent browser access gate (PAN-6042 D-11; Orca ORCA-56, t3code T3-36 and T3-47).
 *
 * Runs on every request an agent caller makes to `/api/browser/agent/*`. The
 * operator caller and the browser pane are never gated. The decision, in order:
 *
 *   1. An invalid managed policy file refuses (`browser_policy_invalid`, fail closed).
 *   2. A locked managed-policy `browser.agentAccess` value wins.
 *   3. `browser.agent_access.projects[<projectKey>]` when set for the caller's project.
 *   4. `browser.agent_access.enabled` when config.yaml sets it.
 *   5. An unlocked managed-policy value (a default config overrides).
 *   6. On (both upstreams default to on).
 *
 * It takes effect on the next call; a refusal tells the agent not to retry.
 */
import type { NormalizedBrowserAgentAccess } from '../config-yaml/browser.js';
import {
  isInvalidManagedPolicy,
  readManagedPolicy,
  type ManagedPolicy,
  type ManagedPolicyResult,
} from '../policy/managed-policy.js';
import { readBrowserConfig } from './config.js';

/** The fields of a browser caller the gate reads (`BrowserCaller` in agent-caller.ts satisfies it). */
export type AgentAccessCaller =
  | { readonly kind: 'operator' }
  | { readonly kind: 'agent'; readonly projectKey: string | null };

export type AgentAccessDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: 'browser_use_disabled' | 'browser_policy_invalid';
      readonly message: string;
    };

export interface AgentAccessDeps {
  readonly config?: () => NormalizedBrowserAgentAccess;
  readonly readPolicy?: () => Promise<ManagedPolicyResult>;
}

/** Where a value came from, for the refusal text. */
type Source = { readonly kind: 'operator' } | { readonly kind: 'policy'; readonly organization: string };

const ALLOWED: AgentAccessDecision = { allowed: true };

function disabled(projectKey: string | null, source: Source): AgentAccessDecision {
  const scope = projectKey ? `for ${projectKey} ` : '';
  const by = source.kind === 'policy' ? source.organization : 'the operator';
  return {
    allowed: false,
    code: 'browser_use_disabled',
    message: `Browser use is turned off ${scope}by ${by}. Do not retry; use your own Playwright or curl instead.`,
  };
}

/** The effective decision for an agent of `projectKey`, given config and a valid (or absent) policy. */
export function decideAgentAccess(
  projectKey: string | null,
  config: NormalizedBrowserAgentAccess,
  policy: ManagedPolicy | null,
): { readonly allowed: boolean; readonly source: Source } {
  const setting = policy?.settings['browser.agentAccess'];
  if (policy && setting?.locked) {
    return { allowed: setting.value, source: { kind: 'policy', organization: policy.organization } };
  }
  const override = projectKey === null ? undefined : config.projects[projectKey];
  if (typeof override === 'boolean') return { allowed: override, source: { kind: 'operator' } };
  if (config.enabledSet) return { allowed: config.enabled, source: { kind: 'operator' } };
  if (policy && setting) {
    return { allowed: setting.value, source: { kind: 'policy', organization: policy.organization } };
  }
  return { allowed: config.enabled, source: { kind: 'operator' } };
}

export async function isAgentBrowserAccessAllowed(
  caller: AgentAccessCaller,
  deps: AgentAccessDeps = {},
): Promise<AgentAccessDecision> {
  if (caller.kind === 'operator') return ALLOWED;
  const policy = await (deps.readPolicy ?? (() => readManagedPolicy()))();
  if (isInvalidManagedPolicy(policy)) {
    return {
      allowed: false,
      code: 'browser_policy_invalid',
      message: `The managed policy at ${policy.path} is invalid: ${policy.invalid}`,
    };
  }
  const config = (deps.config ?? (() => readBrowserConfig().agentAccess))();
  const decision = decideAgentAccess(caller.projectKey, config, policy);
  return decision.allowed ? ALLOWED : disabled(caller.projectKey, decision.source);
}
