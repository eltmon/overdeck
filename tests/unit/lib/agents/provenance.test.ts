/**
 * PAN-630 D-9: a teammate's agents carry `startedBy: operator:member:<userId>`, which every
 * operator rule treats as a human operator and which names the teammate as the owner.
 */
import { describe, expect, it } from 'vitest';

import { isOperatorStartedBy, MEMBER_STARTED_BY_PREFIX, memberOfStartedBy, memberStartedBy } from '../../../../src/lib/agents/provenance.js';

const USER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

describe('member provenance (PAN-630)', () => {
  // AC member-read-routes.ac4
  it('reads no member out of an operator startedBy, and counts a member start as an operator start', () => {
    expect(memberOfStartedBy('operator:dashboard')).toBeNull();
    expect(isOperatorStartedBy(memberStartedBy(USER_ID))).toBe(true);
  });

  it('round-trips the account id and rejects anything that is not one', () => {
    expect(memberStartedBy(USER_ID)).toBe(`${MEMBER_STARTED_BY_PREFIX}${USER_ID}`);
    expect(memberOfStartedBy(memberStartedBy(USER_ID))).toBe(USER_ID);
    expect(memberOfStartedBy('operator:member:not-a-uuid')).toBeNull();
    expect(memberOfStartedBy('operator:member:')).toBeNull();
    expect(memberOfStartedBy(null)).toBeNull();
    expect(memberOfStartedBy(undefined)).toBeNull();
    expect(memberOfStartedBy('flywheel:main')).toBeNull();
  });
});
