/**
 * What the delegation log (PAN-8211) keeps about the writes at a vendor that has one owner (PAN-8213).
 *
 * It keeps one chain for a change: who asked, the owner, the decision of the operator, the grant for the step and how the
 * step ended. It names the operator as `operator` and everybody outside by a digest. No key, no argument of a step and no
 * answer of a vendor is in it. A write that the owner was asked for in its own chat has a chain of its own, and so has each
 * key, sign-in or tool that somebody else was refused.
 */
import { createHash } from 'node:crypto';

import type { DelegationDecision, DelegationParty, ManagedBotPrincipal } from '@overdeck/contracts';

import { ledgerLog } from './log-ledger.js';
import { DELEGATION_RULE_VERSION, openDelegation } from './log-open.js';
import { listOwnerships } from './owner-assign.js';
import { writeOfPrincipal } from './owner-route.js';
import { vendorLabel } from './owner-vendors.js';
import { EVERY_TASK } from './policy-compile.js';
import { lastValidPolicy, loadPolicy, scopeOfProject } from './policy-load.js';

/** Everybody but the operator and an agent of this computer stands in the log without a name. */
const redacted = ({ kind, id, label }: ManagedBotPrincipal): DelegationParty =>
  kind === 'operator' ? { kind, id: 'operator', label: 'operator' } : kind === 'agent' ? { kind, id, label } : { kind, id: `${kind}:${createHash('sha256').update(id).digest('hex').slice(0, 12)}`, label: kind };

/** The policy that counted. The agents that it names are not read here, so with a route for every kind of work it is the newest version without an error. */
async function governed(id: string | null, projectKey: string | null): Promise<void> {
  const scope = scopeOfProject(projectKey);
  const loaded = await loadPolicy(scope, () => Promise.reject(new Error('The agents are not read for the log.')), false).catch(() => null);
  const policy = loaded?.revision == null ? lastValidPolicy(scope) : { revision: loaded.revision, policy: loaded };
  if (policy) ledgerLog.governed(id, { revision: policy.revision, route: policy.policy.routes.some(({ task }) => task === EVERY_TASK) ? EVERY_TASK : null, rules: [] });
}

/** A step of the owner that can write. */
export interface OwnerStep {
  readonly id: string;
  readonly principal: ManagedBotPrincipal;
  readonly projectKey: string | null;
  readonly owner: { readonly id: string; readonly name: string };
  readonly operation: string;
  readonly vendor: string;
  readonly account: string;
  readonly ownerRevision: number;
}

/** The worker id under which the log has the chain of this step; it opens one for a step that nobody had asked for with a request. */
async function chainOf(step: OwnerStep): Promise<string> {
  const request = writeOfPrincipal(step.principal);
  if (request) return request.workerId;
  if (ledgerLog.list({ workerId: step.id }, { limit: 1 }).length > 0) return step.id;
  const target = { kind: 'bot', id: step.owner.id, label: step.owner.name };
  const id = ledgerLog.open({
    direction: 'sent', route: 'owner', parentId: null, caller: redacted(step.principal), callerModel: null, projectKey: step.projectKey, issueId: null, target,
    capabilities: [`write:${step.vendor}`], selection: { kind: 'policy', rule: 'vendor-owner', ruleVersion: DELEGATION_RULE_VERSION, override: null, candidates: [], routeRef: null },
    task: `${step.operation} at ${vendorLabel(step.vendor)} for ${step.account}`, inputs: [step.id],
  });
  ledgerLog.admit(id, step.id);
  ledgerLog.write(id, { vendor: step.vendor, account: step.account, owner: { id: step.owner.id, label: step.owner.name }, revision: step.ownerRevision });
  await governed(id, step.projectKey);
  return step.id;
}

/** Adds a link to the chain of a step. A chain that is only for this step ends with its result, or with a no. */
export async function noteOwnerStep(step: OwnerStep, entry: Pick<DelegationDecision, 'kind' | 'code' | 'by'>): Promise<void> {
  const chain = await chainOf(step);
  ledgerLog.step(chain, { ...entry, reason: `${step.operation} at ${vendorLabel(step.vendor)} for ${step.account}, owner revision ${step.ownerRevision}` });
  if (chain !== step.id) return;
  if (entry.kind === 'decided' && entry.code === 'deny') ledgerLog.ended(chain, 'refused');
  if (entry.kind === 'wrote') ledgerLog.ended(chain, entry.code === 'done' ? 'completed' : entry.code === 'unknown' ? 'unknown-delivery' : 'failed');
}

/** Somebody else than the owner wanted a key, a sign-in or a tool of a vendor that has one. The same again within an hour is one row. */
export async function noteOwnerDenial({ actorId, principal = null, issueId = null, projectKey = null, vendors, what, code, reason }: {
  readonly actorId: string | null;
  /** Instead of `actorId`, when it is the job of a bot. */
  readonly principal?: ManagedBotPrincipal | null;
  readonly issueId?: string | null;
  readonly projectKey?: string | null;
  /** What was asked for. Words that name no vendor with an owner are left out. */
  readonly vendors: readonly string[];
  /** Fixed words, such as `A sign-in`. */
  readonly what: string;
  readonly code: string;
  readonly reason: string;
}): Promise<void> {
  const request = principal && writeOfPrincipal(principal);
  if (request) {
    ledgerLog.step(request.workerId, { kind: 'refused', code, reason });
    return;
  }
  const owned = [...new Set(listOwnerships().map(({ vendor }) => vendor))].filter((vendor) => vendors.includes(vendor));
  const id = await openDelegation({
    issueId, parentId: null, actorId, stranger: principal && redacted(principal), task: `${what} at ${owned.map(vendorLabel).join(', ') || 'a vendor'}`, capabilities: owned.map((vendor) => `write:${vendor}`),
  });
  ledgerLog.place(id, 'owner', { kind: 'bot', id: 'owner', label: 'the owner' }, []);
  await governed(id, projectKey);
  ledgerLog.refuse(id, code, reason);
}
