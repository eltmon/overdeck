/** PAN-8208 WI-1: who is chosen, why, and what a refusal says. */
import type { DelegationTarget } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { type MatchPolicy, type MatchRequest, NO_PREFERENCES, requiredTags, resolveMatch } from '../match-resolve.js';

const target = (id: string, tags: string[], fields: Partial<DelegationTarget> = {}): DelegationTarget => ({
  id, kind: 'a2a', hostId: 'host', hostLabel: 'host', name: id.split('/').at(-1)!, description: null, descriptionOrigin: null, revision: 1,
  tags: tags.map((tag) => ({ tag, origins: ['operator'] })), reachability: 'reachable', grant: 'granted', selectable: true, unavailable: null, ...fields,
});
const offline = { reachability: 'unreachable', selectable: false, unavailable: 'It cannot be reached now.' } as const;
const ungranted = { grant: 'not-granted', selectable: false, unavailable: 'You have no grant to give it work.' } as const;

/** What PAN-8209 will bring. */
const prefers = (...ranks: Array<[string, number]>): MatchPolicy => ({ version: 7, preferences: [{ taskType: null, ranks: ranks.map(([targetId, rank]) => ({ targetId, rank })) }] });

const north = target('a2a/north', ['analytics', 'sql']);
const south = target('a2a/south', ['analytics']);
const ask = (request: Partial<MatchRequest>, targets: DelegationTarget[], policy?: MatchPolicy) => resolveMatch({ tags: ['analytics'], ...request }, targets, policy);
const chosen = (...args: Parameters<typeof ask>) => {
  const result = ask(...args);
  return result.ok ? [result.target.id, result.rule] : [result.code];
};

describe('resolve.ac1: the preference of the policy, and then an order that no list can change', () => {
  it.each([[[north, south]], [[south, north]]])('of two that fit the policy preference wins', (targets) => {
    expect(chosen({}, targets, prefers(['a2a/south', 1], ['a2a/north', 2]))).toEqual(['a2a/south', 'policy-preference']);
    expect(chosen({}, targets, prefers(['a2a/south', 1]))).toEqual(['a2a/south', 'policy-preference']);
    expect(chosen({}, targets, prefers(['a2a/north', 1], ['a2a/south', 1]))).toEqual(['a2a/north', 'lowest-id']);
    expect(chosen({}, targets, NO_PREFERENCES)).toEqual(['a2a/north', 'lowest-id']);
  });

  it('takes the preference for the kind of work before the one for every kind', () => {
    const policy: MatchPolicy = { version: 3, preferences: [...prefers(['a2a/north', 1]).preferences, { taskType: 'report', ranks: [{ targetId: 'a2a/south', rank: 1 }] }] };
    expect(chosen({ taskType: 'report' }, [north, south], policy)).toEqual(['a2a/south', 'policy-preference']);
    expect(chosen({ taskType: 'other' }, [north, south], policy)).toEqual(['a2a/north', 'policy-preference']);
  });

  it('a preference makes nobody eligible', () => {
    const policy = prefers(['a2a/south', 1]);
    expect(chosen({}, [north, { ...south, ...offline }], policy)).toEqual(['a2a/north', 'only-match']);
    expect(chosen({ tags: ['analytics', 'sql'] }, [north, south], policy)).toEqual(['a2a/north', 'only-match']);
  });

  it('keeps the policy version and why the others were passed over', () => {
    const result = ask({}, [target('a2a/west', ['sql']), south, north, target('a2a/east', ['analytics'], offline)], prefers(['a2a/south', 1]));
    expect(result).toMatchObject({ policyVersion: 7, tags: ['analytics'] });
    expect(result.candidates).toEqual([
      { id: 'a2a/east', label: 'east', reason: 'It cannot be reached now.' },
      { id: 'a2a/north', label: 'north', reason: 'Another one came first.' },
      { id: 'a2a/south', label: 'south', reason: null },
      { id: 'a2a/west', label: 'west', reason: 'It lacks analytics.' },
    ]);
  });
});

describe('resolve.ac2: a refusal says what is missing', () => {
  it('a tag that nobody has', () => {
    expect(ask({ tags: ['analytics', 'gpu'] }, [north, south])).toMatchObject({ ok: false, code: 'missing-capability', missing: ['gpu'], error: 'No agent that you can see has gpu.' });
    expect(ask({}, [])).toMatchObject({ code: 'missing-capability', missing: ['analytics'], candidates: [] });
  });

  it('tags that only two together have', () => {
    const split = ask({ tags: ['ios', 'sql'] }, [north, target('a2a/phone', ['ios'])]);
    expect(split).toMatchObject({ ok: false, code: 'no-eligible-target', missing: [], error: expect.stringContaining('No single agent has all of ios, sql') });
  });

  it.each([['offline', offline], ['ungranted', ungranted]])('never chooses one that is %s, named or not', (_what, state) => {
    const closed = { ...north, ...state };
    expect(ask({}, [closed])).toMatchObject({ ok: false, code: 'no-eligible-target', error: expect.stringContaining(state.unavailable) });
    expect(ask({ targetId: closed.id }, [closed])).toMatchObject({ ok: false, code: 'target-unavailable' });
    // Also when it lacks a tag: that refusal is no way around this one.
    expect(ask({ targetId: closed.id, tags: ['gpu'] }, [closed])).toMatchObject({ code: 'target-unavailable', missing: [] });
    expect(ask({ targetId: closed.id, tags: [] }, [closed])).toMatchObject({ code: 'target-unavailable' });
    expect(chosen({}, [closed, south])).toEqual(['a2a/south', 'only-match']);
  });

  it('a named one that lacks a tag, that this door cannot use, or that is not there', () => {
    expect(ask({ targetId: 'a2a/south', tags: ['analytics', 'sql'] }, [north, south])).toMatchObject({ code: 'capability-mismatch', missing: ['sql'], candidates: [{ id: 'a2a/south' }] });
    expect(ask({ targetId: 'a2a/south', refuses: () => 'Not here.' }, [south])).toMatchObject({ code: 'target-unavailable', error: 'south cannot take this work. Not here.' });
    expect(ask({ targetId: 'a2a/secret' }, [south])).toMatchObject({ code: 'unknown-target', candidates: [], target: null });
    expect(chosen({ targetId: 'a2a/south' }, [north, south], prefers(['a2a/north', 1]))).toEqual(['a2a/south', 'named-target']);
  });
});

describe('a request without tags', () => {
  it('is a choice by description and claims no match', () => {
    expect(ask({ tags: [], targetId: 'a2a/south' }, [south])).toMatchObject({ ok: true, rule: 'by-description', tags: [], reason: expect.stringContaining('No capability was required') });
    expect(chosen({ tags: [] }, [south])).toEqual(['nothing-asked']);
  });
});

describe('requiredTags', () => {
  it('knows a tag in every spelling, and none that would grant something', () => {
    expect(requiredTags(['Mobile QA', 'mobile_qa', 'screenshots'])).toEqual(['mobile-qa', 'screenshots']);
    expect(() => requiredTags(['a/b'])).toThrow(/A tag has/);
    expect(() => requiredTags([7])).toThrow(/A tag has/);
    expect(() => requiredTags(['write:github'])).toThrow(/reserved/);
  });
});
