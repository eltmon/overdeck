/** PAN-7177: the combined read gives nobody a feed that its own route refuses them. */
import { describe, expect, it } from 'vitest';
import { NEEDS_YOU_FEEDS } from '../../services/needs-you-state.js';
import { needsYouFeedsFor } from '../needs-you.js';

const ALL = { revision: 4, feeds: Object.fromEntries(NEEDS_YOU_FEEDS.map((name) => [name, []])), ages: Object.fromEntries(NEEDS_YOU_FEEDS.map((name) => [name, 0])), unanswered: [...NEEDS_YOU_FEEDS] };
const SHARED = ['pendingInput', 'agentRequests', 'questions', 'usageLimitHold', 'backendRestart'];
const feedsFor = (kind: string | undefined, viaChannel = false) => Object.keys(needsYouFeedsFor(ALL, { kind, viaChannel }).feeds);

describe('needsYouFeedsFor', () => {
  it.each(['root-session', 'internal-token'])('gives %s every feed', (kind) => {
    expect(feedsFor(kind)).toEqual([...NEEDS_YOU_FEEDS]);
  });

  it('leaves the four operator-only feeds out for a paired device and a phone', () => {
    expect(feedsFor('device')).toEqual([...SHARED, 'fleet']);
    expect(feedsFor('phone', true)).toEqual([...SHARED, 'fleet']);
  });

  it('leaves the other machines out for a linked machine and a connector', () => {
    expect(feedsFor('machine', true)).toEqual(SHARED);
    expect(feedsFor('connector', true)).toEqual(SHARED);
  });

  it('names an unanswered feed only to a caller that may read it', () => {
    expect(needsYouFeedsFor(ALL, { kind: 'machine', viaChannel: true }).unanswered).toEqual(SHARED);
    expect(needsYouFeedsFor(ALL, { kind: 'root-session', viaChannel: false }).unanswered).toEqual([...NEEDS_YOU_FEEDS]);
  });

  it("leaves the questions out for a token: an agent reads only its own, on their route (PAN-7201)", () => {
    expect(feedsFor('token')).toEqual([...SHARED.filter((name) => name !== 'questions'), 'fleet']);
  });

  it('gives an unknown caller no operator-only feed', () => {
    expect(feedsFor(undefined)).toEqual([...SHARED.filter((name) => name !== 'questions'), 'fleet']);
  });
});
