/** PAN-7177: the combined read gives nobody a feed that its own route refuses them. */
import { describe, expect, it } from 'vitest';
import { NEEDS_YOU_FEEDS } from '../../services/needs-you-state.js';
import { needsYouFeedsFor } from '../needs-you.js';

const ALL = { revision: 4, feeds: Object.fromEntries(NEEDS_YOU_FEEDS.map((name) => [name, []])) };
const SHARED = ['pendingInput', 'agentRequests', 'usageLimitHold', 'backendRestart'];
const feedsFor = (kind: string | undefined, viaChannel = false) => Object.keys(needsYouFeedsFor(ALL, { kind, viaChannel }).feeds);

describe('needsYouFeedsFor', () => {
  it.each(['root-session', 'internal-token'])('gives %s all nine feeds', (kind) => {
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

  it('gives an unknown caller no operator-only feed', () => {
    expect(feedsFor(undefined)).toEqual([...SHARED, 'fleet']);
  });
});
