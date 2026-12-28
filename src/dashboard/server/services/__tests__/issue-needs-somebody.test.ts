/** PAN-7712 WI-4: when a merged issue needs a person, and in which words. */
import type { DerivedCloseOut, ProjectDeploySnapshot } from '@overdeck/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const facts = vi.hoisted(() => ({
  closeOut: undefined as DerivedCloseOut | undefined,
  deploys: {} as Record<string, Partial<ProjectDeploySnapshot>>,
}));
vi.mock('../issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getDerivedState: (id: string) => (id === 'PAN-7693' ? { issueId: id, state: 'merged', closeOut: facts.closeOut } : null) }),
}));
vi.mock('../deploy-progress.js', () => ({ currentDeployProjection: () => facts.deploys }));
vi.mock('../../../../lib/projects.js', () => ({ resolveProjectFromIssueSync: () => ({ projectKey: 'overdeck' }) }));

import { issueNeed } from '../issue-needs-somebody.js';

beforeEach(() => {
  facts.closeOut = undefined;
  facts.deploys = {};
});

describe('issueNeed', () => {
  it('a close-out that only a person can move: the short reason, and the full one as details', () => {
    facts.closeOut = { status: 'held', reason: 'a branch still has unmerged commits', details: 'The branch feature/pan-7693 has 2 commits.', needsYou: true };
    expect(issueNeed('PAN-7693')).toEqual({
      issueId: 'PAN-7693',
      text: 'PAN-7693 does not close by itself: a branch still has unmerged commits.',
      details: 'The branch feature/pan-7693 has 2 commits.',
    });
  });

  it('a change that is not live, when the deployment of its project failed', () => {
    facts.closeOut = { status: 'not-live', details: 'The dashboard runs 41b7893.' };
    facts.deploys = { overdeck: { phase: 'failed', error: 'the build failed' } };
    expect(issueNeed('PAN-7693')).toEqual({
      issueId: 'PAN-7693', text: 'PAN-7693 is merged, but its deployment failed.', details: 'the build failed',
    });
    facts.deploys = { overdeck: { phase: 'failed' } };
    expect(issueNeed('PAN-7693')?.details).toBe('The dashboard runs 41b7893.');
  });

  it.each<[string, DerivedCloseOut | undefined, Record<string, Partial<ProjectDeploySnapshot>>]>([
    ['a hold that ends by itself', { status: 'held', reason: 'its agent is paused', details: 'x' }, {}],
    ['a change that only waits for its deployment', { status: 'not-live', details: 'x' }, {}],
    ['one that is being deployed', { status: 'not-live', details: 'x' }, { overdeck: { phase: 'building' } }],
    ['a failed deployment of another project', { status: 'not-live', details: 'x' }, { krux: { phase: 'failed' } }],
    ['a failed deployment when the issue is live already', { status: 'scheduled', closesAt: '2026-12-28T00:00:00Z' }, { overdeck: { phase: 'failed' } }],
    ['an issue that a person always closes', { status: 'manual', details: 'x' }, { overdeck: { phase: 'failed' } }],
    ['nothing known', undefined, { overdeck: { phase: 'failed' } }],
  ])('nobody for %s', (_name, closeOut, deploys) => {
    facts.closeOut = closeOut;
    facts.deploys = deploys;
    expect(issueNeed('PAN-7693')).toBeNull();
  });

  it('nobody for an issue without a derived state', () => {
    expect(issueNeed('PAN-1')).toBeNull();
  });
});
