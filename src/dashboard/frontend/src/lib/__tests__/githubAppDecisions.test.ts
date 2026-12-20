/** PAN-6896 WI-15: one Needs-you item while the user's GitHub App lacks something. */
import type { GitHubAppCheck, GitHubAppMissing, GitHubAppView } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { PENDING_INPUT_KIND_LABEL } from '../pendingInput';
import { githubAppDecisions } from '../useDecisions';

const row = (kind: 'permission' | 'event', name: string): GitHubAppMissing => ({
  kind, name, label: name, access: kind === 'permission' ? 'write' : null, tier: 'required', reason: 'A reason.', current: null,
});
const view = (check: Partial<GitHubAppCheck> | null, missingSince: string | null = null): GitHubAppView => ({
  state: 'connected', slug: 'overdeck-octo', installUrl: null, canConnect: false, blockedReason: null, owners: [],
  connect: { state: 'idle', startUrl: null, message: null, deleteUrl: null }, requirements: [], missingSince,
  check: check && { checkedAt: '2026-12-20T00:00:00.000Z', slug: 'overdeck-octo', permissionsUrl: null, missing: [], installations: [], error: null, ...check },
});

describe('githubAppDecisions', () => {
  it('gives no item for a complete App, no check, or no answer', () => {
    expect(githubAppDecisions(null)).toEqual([]);
    expect(githubAppDecisions(view(null))).toEqual([]);
    expect(githubAppDecisions(view({}))).toEqual([]);
    expect(githubAppDecisions(view({ error: 'Overdeck could not reach GitHub.' }))).toEqual([]);
  });

  it.each([{}, { check: {} }, { check: { missing: [] } }, { check: { missing: 'x', installations: [] } }])('gives no item for the other shape %j', (body) => {
    expect(githubAppDecisions(body as unknown as GitHubAppView)).toEqual([]);
  });

  it('gives exactly one non-blocking item for a missing event and permission', () => {
    const incomplete = view({ missing: [row('permission', 'issues'), row('event', 'workflow_run')] }, '2026-12-19T10:00:00.000Z');
    expect(githubAppDecisions(incomplete)).toEqual([{
      id: 'github-app', source: 'agent', label: 'GitHub App needs an update', kinds: ['githubAppIncomplete'],
      since: '2026-12-19T10:00:00.000Z', blocking: false, githubApp: incomplete,
    }]);
    expect(PENDING_INPUT_KIND_LABEL.githubAppIncomplete).toBe('GitHub App is missing permissions');
  });

  it('also covers a change that one account has not accepted', () => {
    expect(githubAppDecisions(view({ installations: [{ id: '2', account: 'acme', missing: [row('permission', 'issues')], reviewUrl: '' }] }))).toHaveLength(1);
  });

  it('no-item-tests.ac1: exactly one item for one missing required row', () => {
    expect(githubAppDecisions(view({ missing: [row('permission', 'issues')] }))).toHaveLength(1);
  });

  it('no-item-tests.ac2: no item while only optional rows are missing, at either level', () => {
    const optionalRow = { ...row('permission', 'checks'), tier: 'optional' as const };
    expect(githubAppDecisions(view({
      missing: [],
      optionalMissing: [optionalRow],
      installations: [{ id: '2', account: 'acme', missing: [], optionalMissing: [optionalRow], reviewUrl: '' }],
    }))).toEqual([]);
  });
});
