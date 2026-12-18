/**
 * PAN-6521 D-10: the in-memory team presence registry. Every call takes `nowMs`, so no timers are needed.
 */
import { describe, expect, it } from 'vitest';
import { createTeamPresence, PRESENCE_TTL_MS, teamPresence } from '../team-presence.js';

const A = 'member:user-a' as const;
const B = 'member:user-b' as const;

describe('team presence registry (PAN-6521 D-10)', () => {
  // AC presence-registry.ac1
  it('lists a fresh entry and deletes it once it is older than the TTL', () => {
    const presence = createTeamPresence();
    presence.here(A, 'octo-a', 'alpha', 'PAN-1', 0);
    expect(presence.peers('alpha', 59_999, B)).toEqual([{ key: A, login: 'octo-a', issueIds: ['PAN-1'], lastSeenMs: 0 }]);
    expect(presence.peers('alpha', PRESENCE_TTL_MS + 1, B)).toEqual([]);
    // The expired entry is gone, not just hidden: an earlier time does not bring it back.
    expect(presence.peers('alpha', 0, B)).toEqual([]);
  });

  // AC presence-registry.ac2
  it('groups a principal entries, keeps it online after gone on one task, and clearPrincipal removes it everywhere', () => {
    const presence = createTeamPresence();
    presence.here(A, 'octo-a', 'alpha', 'PAN-2', 10);
    presence.here(A, 'octo-a', 'alpha', null, 20);
    presence.here(A, 'octo-a', 'alpha', 'PAN-1', 30);
    presence.here(A, 'octo-a', 'beta', null, 30);
    expect(presence.peers('alpha', 40, B)).toEqual([{ key: A, login: 'octo-a', issueIds: ['PAN-1', 'PAN-2'], lastSeenMs: 30 }]);

    presence.gone(A, 'alpha', 'PAN-1');
    presence.gone(A, 'alpha', 'PAN-2');
    expect(presence.peers('alpha', 40, B)).toEqual([{ key: A, login: 'octo-a', issueIds: [], lastSeenMs: 20 }]);

    presence.clearPrincipal(A);
    expect(presence.peers('alpha', 40, B)).toEqual([]);
    expect(presence.peers('beta', 40, B)).toEqual([]);
  });

  // AC presence-registry.ac3
  it('never lists the excluded principal and keeps projects apart', () => {
    const presence = createTeamPresence();
    presence.here(A, 'octo-a', 'alpha', 'PAN-1', 0);
    presence.here(B, 'octo-b', 'beta', 'PAN-9', 0);
    presence.here('operator', 'host', 'alpha', null, 0);
    expect(presence.peers('alpha', 1, A).map((peer) => peer.key)).toEqual(['operator']);
    expect(presence.peers('alpha', 1).map((peer) => peer.key)).toEqual(['operator', A]); // sorted by login: host < octo-a
    expect(presence.peers('alpha', 1).some((peer) => peer.key === B)).toBe(false);
    expect(presence.peers('beta', 1, A)).toEqual([{ key: B, login: 'octo-b', issueIds: ['PAN-9'], lastSeenMs: 0 }]);
  });

  it('teamPresence returns one process singleton', () => {
    expect(teamPresence()).toBe(teamPresence());
  });
});
