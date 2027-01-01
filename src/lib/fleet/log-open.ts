/**
 * Opens the row of a delegation in the log (PAN-8211): who asks, with which model, for which project,
 * and how the target is chosen. Every door that takes a request calls `openDelegation` before it
 * decides anything, and hands the id on to whoever starts the work. Never throws; null means that
 * nothing is recorded, and the work goes on.
 */
import type { DelegationParty, DelegationPlaybook, DelegationSelection } from '@overdeck/contracts';

import { getAgentState } from '../agents/agent-state-read.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import { ledgerLog, type LedgerLog, type NewDelegation } from './log-ledger.js';
import { normalizeTag } from './tags-catalog.js';

/** Raise this with every change of how a rule below is chosen. */
export const DELEGATION_RULE_VERSION = 2;

/** A door names each field. It never spreads a request body into this: `stranger`, `actorId` and `startedBy` say who asks, and `playbook` is only for `playbooks-run.ts`. */
export interface DelegationRequest {
  issueId: string | null;
  parentId: string | null;
  /** The agent or conversation whose credential asks. It wins over the parent, which a body can name. */
  actorId?: string | null;
  /** Somebody who is neither the operator nor an agent here, as the credential names them. */
  stranger?: DelegationParty | null;
  task: string;
  model?: unknown;
  harness?: unknown;
  /** A linked machine's label or id, or `auto`. */
  machine?: unknown;
  needs?: unknown;
  /** The capabilities that the target must have (PAN-8208). */
  capabilities?: unknown;
  /** The qualified id of the target that the caller names (PAN-8208). */
  target?: unknown;
  /** A registered external agent. */
  a2a?: unknown;
  readOnly?: unknown;
  chrome?: unknown;
  /** The step of a playbook that this is (PAN-8214). */
  playbook?: DelegationPlaybook | null;
  /** What else changes a request that is matched by capabilities (PAN-8208): a retry with another one is a new delegation, so one row stands for one job. */
  inputs?: readonly unknown[];
  /** The linked machine that asks this one. */
  startedBy?: { environmentId: string; parentId: string | null } | null;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

async function callerOf(request: DelegationRequest): Promise<{ caller: DelegationParty; model: string | null }> {
  if (request.startedBy) {
    const { environmentId } = request.startedBy;
    const { listLinks } = await import('../anywhere/link-store.js');
    const link = (await listLinks().catch(() => [])).find((candidate) => candidate.environmentId === environmentId);
    return { caller: { kind: 'machine', id: environmentId, label: link?.label ?? environmentId }, model: null };
  }
  if (request.stranger) return { caller: request.stranger, model: null };
  const askerId = request.actorId ?? request.parentId;
  if (askerId === null) return { caller: { kind: 'operator', id: 'operator', label: 'operator' }, model: null };
  const agent = getAgentState(askerId);
  if (agent) return { caller: { kind: 'agent', id: askerId, label: agent.role }, model: agent.model || null };
  const { getConversationByTmuxSession } = await import('../overdeck/conversations.js');
  const conversation = getConversationByTmuxSession(askerId);
  return { caller: { kind: conversation ? 'conversation' : 'other', id: askerId, label: conversation ? 'conversation' : 'other' }, model: conversation?.model ?? null };
}

/** A worker of a review agent stands behind the routing decision that chose that reviewer. */
async function routeRefOf({ issueId, parentId }: DelegationRequest): Promise<string | null> {
  if (issueId === null || parentId === null) return null;
  const reviewer = `agent-${issueId.toLowerCase()}-review`;
  if (parentId !== reviewer && !parentId.startsWith(`${reviewer}-`)) return null;
  const { reviewRouteRef } = await import('../cloister/review-route-records.js');
  return reviewRouteRef(issueId);
}

function targetOf(request: DelegationRequest, needs: readonly string[], capabilities: readonly string[]): Pick<NewDelegation, 'route' | 'target'> & Pick<DelegationSelection, 'kind' | 'rule' | 'override'> {
  const named = text(request.target);
  const a2a = text(request.a2a) ?? (named?.startsWith('a2a/') ? named.slice('a2a/'.length) : null);
  if (a2a) return { route: 'a2a', target: { kind: 'a2a', id: a2a, label: a2a }, kind: 'override', rule: 'named-agent', override: `a2a=${a2a}` };
  const machine = text(request.machine);
  const model = text(request.model);
  const harness = text(request.harness);
  const chosen = [machine && machine.toLowerCase() !== 'auto' ? `machine=${machine}` : null, harness && `harness=${harness}`, model && `model=${model}`].filter(Boolean).join(' ');
  const target: DelegationParty = { kind: 'local', id: model ?? 'default', label: model ?? 'default model' };
  if (named) return { route: 'local', target: { kind: 'local', id: named, label: named }, kind: 'override', rule: 'named-target', override: [`target=${named}`, chosen].filter(Boolean).join(' ') };
  if (capabilities.length > 0) return { route: 'local', target, kind: 'matched', rule: 'required-capabilities', override: chosen || null };
  if (chosen) return { route: 'local', target, kind: 'override', rule: machine && chosen.startsWith('machine=') ? 'named-machine' : 'named-model', override: chosen };
  if (machine || needs.length > 0) return { route: 'local', target, kind: 'matched', rule: machine ? 'auto-placement' : 'required-tags', override: null };
  return { route: 'local', target, kind: 'policy', rule: 'worker-role', override: null };
}

export async function openDelegation(request: DelegationRequest, ledger: Pick<LedgerLog, 'open'> = ledgerLog): Promise<string | null> {
  try {
    const issueId = request.issueId?.toUpperCase() ?? null;
    const listed = (raw: unknown): string[] => (typeof raw === 'string' ? raw.split(',') : Array.isArray(raw) ? raw : []).flatMap((tag: unknown) => text(tag)?.toLowerCase() ?? []);
    const needs = listed(request.needs);
    const capabilities = [...new Set(listed(request.capabilities).map((tag) => normalizeTag(tag) ?? tag))].sort();
    const [{ caller, model }, routeRef] = await Promise.all([callerOf(request), routeRefOf(request)]);
    const { route, target, kind, rule, override } = targetOf(request, needs, capabilities);
    return ledger.open({
      direction: request.startedBy ? 'received' : 'sent',
      route,
      parentId: request.startedBy ? request.startedBy.parentId : request.parentId,
      caller,
      callerModel: model,
      projectKey: issueId === null ? null : resolveProjectFromIssueSync(issueId)?.projectKey ?? null,
      issueId,
      target,
      capabilities: [...capabilities, ...needs, ...(request.chrome === true ? ['chrome'] : []), ...(request.readOnly === true ? ['read-only'] : [])],
      selection: { kind, rule, ruleVersion: DELEGATION_RULE_VERSION, override, candidates: [], routeRef },
      task: request.task,
      playbook: request.playbook,
      inputs: request.inputs,
    });
  } catch (error) {
    console.warn(`[delegation-log] could not record a delegation: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * Runs the rest of a door under the row `id` and records its answer when that is no success, or its
 * error. A row that ended on the way keeps its end.
 */
export async function recordAnswer<T>(id: string | null, run: () => Promise<T>, read: (answer: T) => { status: number; body: unknown }): Promise<T> {
  let answer: T;
  try {
    answer = await run();
  } catch (error) {
    ledgerLog.refuse(id, null, error instanceof Error ? error.message : String(error));
    throw error;
  }
  const { status, body } = read(answer);
  if (status >= 200 && status < 300) return answer;
  const { code, error } = (body ?? {}) as { code?: unknown; error?: unknown };
  ledgerLog.refuse(id, typeof code === 'string' ? code : null, typeof error === 'string' ? error : `status ${status}`);
  return answer;
}
