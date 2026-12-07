/**
 * Where a browser tab's traffic leaves from (PAN-6047 §5.7, D-4, D-10, D-12, D-26).
 *
 * `resolveExecutionHost(owner, profileId)` is the default for a new tab, in order:
 *  1. the incognito profile → local (D-4: the shared browser has no per-process proxy);
 *  2. `browser.network.linked_routing: local` → local;
 *  3. a conversation named `@<env>/<name>` → that linked machine;
 *  4. an issue → the machine of its newest active remote agent that runs on a linked machine
 *     (a linked conversation that only names the issue does not move the issue's default);
 *  5. otherwise local.
 * A result whose environment is in `linked_routing_exceptions`, whose link is missing or revoked,
 * or whose link's access is not `operator` (D-26) falls back to local.
 *
 * `validateExecutionHost` checks an explicit host (operator routes only, D-12): the link must exist
 * and not be revoked (404 `machine_not_found`), carry operator access (409
 * `machine_access_insufficient`), and the profile must not be incognito (400
 * `execution_host_unsupported`). The label always comes from the link store, never the caller.
 */
import {
  INCOGNITO_BROWSER_PROFILE_ID,
  LOCAL_BROWSER_EXECUTION_HOST,
  type BrowserExecutionHost,
  type BrowserTabOwner,
} from '@overdeck/contracts';

import type { NormalizedBrowserNetwork } from '../config-yaml/browser-network.js';
import { BrowserExecutionHostError } from './host-errors.js';

export interface ExecutionHostLink {
  readonly environmentId: string;
  readonly label: string;
  readonly access: string;
  readonly revokedAt: string | null;
}

export interface ExecutionHostDeps {
  readonly network: () => Pick<NormalizedBrowserNetwork, 'linkedRouting' | 'linkedRoutingExceptions'>;
  readonly links: () => ReadonlyArray<ExecutionHostLink>;
  /** Active remote agents that run on linked machines, for issue defaults. */
  readonly linkedRemoteAgents: () => ReadonlyArray<{ readonly issueId: string; readonly environmentId: string; readonly startedAt: string }>;
}

const LINKED_CONVERSATION = /^@([^/]+)\/.+$/;

const usableLink = (deps: ExecutionHostDeps, environmentId: string): ExecutionHostLink | null =>
  deps.links().find((link) => link.environmentId === environmentId && link.revokedAt === null && link.access === 'operator') ?? null;

export function resolveExecutionHost(owner: BrowserTabOwner, profileId: string, deps: ExecutionHostDeps): BrowserExecutionHost {
  if (profileId === INCOGNITO_BROWSER_PROFILE_ID) return LOCAL_BROWSER_EXECUTION_HOST;
  const network = deps.network();
  if (network.linkedRouting === 'local') return LOCAL_BROWSER_EXECUTION_HOST;
  let environmentId: string | null = null;
  if (owner.kind === 'conversation') {
    environmentId = LINKED_CONVERSATION.exec(owner.name)?.[1] ?? null;
  } else if (owner.kind === 'issue') {
    const newest = deps
      .linkedRemoteAgents()
      .filter((agent) => agent.issueId.toUpperCase() === owner.issueId.toUpperCase())
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    environmentId = newest?.environmentId ?? null;
  }
  if (environmentId === null || network.linkedRoutingExceptions.includes(environmentId)) return LOCAL_BROWSER_EXECUTION_HOST;
  const link = usableLink(deps, environmentId);
  return link ? { kind: 'linked', environmentId, label: link.label } : LOCAL_BROWSER_EXECUTION_HOST;
}

/** Checks an explicit execution host and answers it with the link store's label. */
export function validateExecutionHost(
  host: BrowserExecutionHost,
  profileId: string,
  deps: Pick<ExecutionHostDeps, 'links'>,
): BrowserExecutionHost {
  if (host.kind === 'local') return LOCAL_BROWSER_EXECUTION_HOST;
  const link = deps.links().find((candidate) => candidate.environmentId === host.environmentId && candidate.revokedAt === null);
  if (!link) {
    throw new BrowserExecutionHostError({ reason: 'machine_not_found', detail: `No linked machine matches ${host.environmentId}.` });
  }
  if (profileId === INCOGNITO_BROWSER_PROFILE_ID) {
    throw new BrowserExecutionHostError({
      reason: 'execution_host_unsupported',
      detail: `Incognito tabs browse from this machine only. Use another profile to browse through ${link.label}.`,
    });
  }
  if (link.access !== 'operator') {
    throw new BrowserExecutionHostError({
      reason: 'machine_access_insufficient',
      detail: `${link.label} lets this machine act there only as an agent, so tabs cannot browse through it. Relink it with operator access.`,
    });
  }
  return { kind: 'linked', environmentId: link.environmentId, label: link.label };
}

/** Reads `kind` and `environmentId` of a request body's `executionHost`; null when it is not one. */
export function parseExecutionHostInput(value: unknown): BrowserExecutionHost | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  if (record.kind === 'local') return LOCAL_BROWSER_EXECUTION_HOST;
  if (record.kind === 'linked' && typeof record.environmentId === 'string' && record.environmentId.trim() !== '') {
    // The label is the link store's; validateExecutionHost replaces this one.
    return { kind: 'linked', environmentId: record.environmentId.trim(), label: '' };
  }
  return null;
}
