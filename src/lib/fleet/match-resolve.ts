/**
 * Chooses who gets a piece of work by the capabilities it needs (PAN-8208). A pure function: it reads no
 * file, no clock and no table, so the same request, targets and policy always give the same answer.
 *
 * It gets only the targets that the caller may see (`agent-directory-targets.ts`), so an answer cannot name
 * another one: a tag that only a hidden target has is answered like a tag that nobody has. Each target
 * brings along whether the caller may give it work and whether it can be reached. No tag changes that.
 *
 * One target must have all the tags. Of those that have them, the policy's lowest rank wins, then its
 * tie-breaking tags, then the agent that the step of a playbook prefers (PAN-8214), and then the lowest qualified id, never the order of the list. A request without tags
 * chose its target itself, by its description; the answer says so and claims no match.
 *
 * `MatchPolicy` comes from the fleet policy (PAN-8209, `policy-apply.ts`). A target that it forbids takes no such
 * work, named or not. Without a policy, `NO_PREFERENCES` is used.
 * `match-guard.ts` asks this module again just before the work starts.
 */
import type { DelegationCandidate, DelegationTarget } from '@overdeck/contracts';

import { sameAgent } from './policy-compile.js';
import { normalizeTag, parseTags } from './tags-catalog.js';

/** Raise this with every change of how `resolveMatch` chooses. */
export const MATCH_RULE_VERSION = 3;

export interface MatchPreference {
  /** A kind of work, such as `review`; null is for every kind that has no preference of its own. */
  readonly taskType: string | null;
  /** The lowest rank wins; two targets can have the same. A target that is not here comes after all that are. */
  readonly ranks: ReadonlyArray<{ readonly targetId: string; readonly rank: number }>;
  /** Of equal ranks, a target with the first of these tags wins, then one with the second. */
  readonly tieBreak?: readonly string[];
  /** The ids that never get this work. */
  readonly forbid?: readonly string[];
}

export interface MatchPolicy {
  /** Goes up with every change, and is kept with each decision. */
  readonly version: number;
  readonly preferences: readonly MatchPreference[];
}

export const NO_PREFERENCES: MatchPolicy = { version: 0, preferences: [] };

export interface MatchRequest {
  /** Normalized, as `requiredTags` gives them. */
  readonly tags: readonly string[];
  readonly taskType?: string | null;
  /** The id of the one target that the caller wants. */
  readonly targetId?: string | null;
  /** An agent that wins only when the policy leaves several. It gives no right and never wins against the policy. */
  readonly prefer?: string | null;
  /** Why this door cannot hand the work to a target, or null when it can. */
  readonly refuses?: (target: DelegationTarget) => string | null;
}

export type MatchRule = 'named-target' | 'only-match' | 'policy-preference' | 'playbook-preference' | 'lowest-id' | 'by-description';

export type MatchRefusalCode =
  /** Neither a capability nor a target. */
  | 'nothing-asked'
  /** The named target is not there, or the caller may not see it. */
  | 'unknown-target'
  /** The named target takes no work from this caller now. */
  | 'target-unavailable'
  /** The named target takes work and lacks a tag. Only this one can get an exception of the operator. */
  | 'capability-mismatch'
  /** Nobody the caller can see has one of the tags. */
  | 'missing-capability'
  /** Each tag is there, but no target that takes work has all of them. */
  | 'no-eligible-target';

interface MatchFacts {
  readonly tags: readonly string[];
  readonly taskType: string | null;
  readonly policyVersion: number;
  /** All that were looked at, by id. `reason` says why one was passed over; it is null for the chosen one. */
  readonly candidates: readonly DelegationCandidate[];
}

export interface MatchChoice extends MatchFacts {
  readonly ok: true;
  readonly target: DelegationTarget;
  readonly rule: MatchRule;
  readonly reason: string;
}

export interface MatchRefusal extends MatchFacts {
  readonly ok: false;
  readonly code: MatchRefusalCode;
  readonly error: string;
  readonly missing: readonly string[];
  /** The named target, once the caller may know about it. */
  readonly target: DelegationTarget | null;
}

export type MatchResult = MatchChoice | MatchRefusal;

/** The tags of a request, normalized; two spellings of one tag are one. Throws `TagError`, also for `write:<vendor>`, which no tag can give. */
export function requiredTags(raw: readonly unknown[]): string[] {
  const spelled = new Map(raw.map((text) => [typeof text === 'string' ? normalizeTag(text) ?? text : text, text]));
  return parseTags([...spelled.values()]);
}

const byId = (a: DelegationTarget, b: DelegationTarget): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const lacks = (target: DelegationTarget, tags: readonly string[]): string[] => tags.filter((tag) => !target.tags.some((has) => has.tag === tag));

export function resolveMatch(request: MatchRequest, visible: readonly DelegationTarget[], policy: MatchPolicy = NO_PREFERENCES): MatchResult {
  const { tags, taskType = null, targetId = null, prefer = null } = request;
  const targets = [...visible].sort(byId);
  const { ranks, tieBreak = [], forbid = [] } = policy.preferences.find((preference) => taskType !== null && preference.taskType === taskType) ?? policy.preferences.find((preference) => preference.taskType === null) ?? { ranks: [] };
  const closedTo = (target: DelegationTarget): string | null => {
    if (!target.selectable) return target.unavailable ?? 'It takes no work now.';
    return forbid.includes(target.id) ? 'The fleet policy forbids this work for it.' : request.refuses?.(target) ?? null;
  };
  const passedOver = (target: DelegationTarget): string | null => {
    const missing = lacks(target, tags);
    return missing.length > 0 ? `It lacks ${missing.join(', ')}.` : closedTo(target);
  };
  const facts = (looked: readonly DelegationTarget[], chosen: DelegationTarget | null): MatchFacts => ({
    tags, taskType, policyVersion: policy.version,
    candidates: looked.map((target) => ({ id: target.id, label: target.name, reason: target === chosen ? null : passedOver(target) ?? 'Another one came first.' })),
  });
  const refuse = (looked: readonly DelegationTarget[], code: MatchRefusalCode, error: string, missing: readonly string[] = [], target: DelegationTarget | null = null): MatchRefusal =>
    ({ ok: false, code, error, missing, target, ...facts(looked, null) });
  const choose = (looked: readonly DelegationTarget[], target: DelegationTarget, rule: MatchRule, reason: string): MatchChoice =>
    ({ ok: true, target, rule, reason, ...facts(looked, target) });

  if (targetId !== null) {
    const named = targets.find(({ id }) => id === targetId);
    if (!named) return refuse([], 'unknown-target', 'There is no such agent, or you may not see it. List the agents to get an id.');
    const closed = closedTo(named);
    // Before the tags: an exception for a tag must never look like a way around this.
    if (closed !== null) return refuse([named], 'target-unavailable', `${named.name} cannot take this work. ${closed}`, [], named);
    const missing = lacks(named, tags);
    if (missing.length > 0) return refuse([named], 'capability-mismatch', `${named.name} lacks ${missing.join(', ')}.`, missing, named);
    return tags.length === 0
      ? choose([named], named, 'by-description', 'The caller chose it by its description. No capability was required.')
      : choose([named], named, 'named-target', `The caller named it, and it has ${tags.join(', ')}.`);
  }
  if (tags.length === 0) return refuse([], 'nothing-asked', `${taskType === null ? '' : `The fleet policy has no route for ${taskType}. `}Name the capabilities that the work needs, or the agent that gets it.`);

  const fitting = targets.filter((target) => lacks(target, tags).length === 0);
  const eligible = fitting.filter((target) => closedTo(target) === null);
  if (eligible.length === 0) {
    const nobodyHas = tags.filter((tag) => targets.every((target) => lacks(target, [tag]).length > 0));
    if (nobodyHas.length > 0) return refuse(targets, 'missing-capability', `No agent that you can see has ${nobodyHas.join(', ')}.`, nobodyHas);
    if (fitting.length === 0) return refuse(targets, 'no-eligible-target', `No single agent has all of ${tags.join(', ')}. Split the work, or ask for fewer capabilities.`);
    return refuse(targets, 'no-eligible-target', `No agent with ${tags.join(', ')} can take this work now. ${fitting.map((target) => `${target.name}: ${closedTo(target)}`).join(' ')}`);
  }

  const rankOf = (target: DelegationTarget): number => Math.min(Infinity, ...ranks.filter((rank) => rank.targetId === target.id).map(({ rank }) => rank));
  const best = Math.min(...eligible.map(rankOf));
  const preferred = eligible.filter((target) => rankOf(target) === best);
  const deciding: string[] = [];
  const first = tieBreak.reduce((left, tag) => {
    const having = left.filter((target) => lacks(target, [tag]).length === 0);
    if (having.length === 0 || having.length === left.length) return left;
    deciding.push(tag);
    return having;
  }, preferred);
  const winner = first[0]!;
  const has = `It has ${tags.join(', ')}`;
  if (eligible.length === 1) return choose(targets, winner, 'only-match', `${has}, and no other agent that has this can take the work.`);
  if (preferred.length === 1) return choose(targets, winner, 'policy-preference', `${has}, and the policy prefers it.`);
  if (first.length === 1) return choose(targets, winner, 'policy-preference', `${has}. ${preferred.length} agents are equally good, and the policy then prefers ${deciding.join(', ')}.`);
  const named = prefer === null ? undefined : first.find(({ id }) => sameAgent(prefer, id));
  if (named) return choose(targets, named, 'playbook-preference', `${has}. ${first.length} agents are equally good for the policy, and the playbook prefers it.`);
  return choose(targets, winner, 'lowest-id', `${has}. ${first.length} agents are equally good, and its id comes first.`);
}
