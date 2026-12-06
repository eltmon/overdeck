import { describe, expect, it } from 'vitest';

import { noAgentPrNotice } from './deriveNoAgentPrNotice';
import type { DerivedIssueState } from '../../types';

function derived(over: Partial<DerivedIssueState> = {}): DerivedIssueState {
  return {
    issueId: 'PAN-5687',
    state: 'in-review',
    ...over,
  };
}

describe('noAgentPrNotice (PAN-5934 FR-5)', () => {
  it('a draft PR on GitHub names gh pr ready and pan review request', () => {
    const notice = noAgentPrNotice(
      derived({ pr: { url: 'https://github.com/eltmon/overdeck/pull/5718', number: 5718, reviewState: 'none', checks: 'pending', mergeable: null, isDraft: true } }),
      'PAN-5687',
    );

    expect(notice?.heading).toBe('PR #5718 is a draft');
    expect(notice?.body).toContain('gh pr ready 5718');
    expect(notice?.body).toContain('pan review request PAN-5687');
  });

  it('a draft PR on a non-GitHub forge omits gh pr ready', () => {
    const notice = noAgentPrNotice(
      derived({ pr: { url: 'https://gitlab.example.com/o/r/-/merge_requests/9', number: 9, reviewState: 'none', checks: 'pending', mergeable: null, isDraft: true } }),
      'PAN-1',
    );

    expect(notice?.body).not.toContain('gh pr ready');
  });

  it('an outside-pipeline PR returns the fix verbatim', () => {
    const fix = 'Run `pan review request PAN-1`.';
    const notice = noAgentPrNotice(
      derived({
        pr: { url: 'https://github.com/o/r/pull/1', number: 1, reviewState: 'none', checks: 'pending', mergeable: null },
        prOutsidePipeline: { prNumber: 1, fix },
      }),
      'PAN-1',
    );

    expect(notice?.heading).toBe('PR #1 is open, but the pipeline never picked it up');
    expect(notice?.body).toBe(fix);
  });

  it('a plain open PR says no agent has run on this issue', () => {
    const notice = noAgentPrNotice(
      derived({ pr: { url: 'https://github.com/o/r/pull/2', number: 2, reviewState: 'none', checks: 'pending', mergeable: null } }),
      'PAN-2',
    );

    expect(notice?.heading).toBe('PR #2 is open, and no agent has run on this issue');
    expect(notice?.body).toBe('Run `pan review request PAN-2` to verify and review it.');
  });

  it('returns null for a merged PR, a closed state, or no PR at all', () => {
    expect(noAgentPrNotice(
      derived({ state: 'merged', pr: { url: 'https://github.com/o/r/pull/3', number: 3, reviewState: 'none', checks: 'green', mergeable: true, merged: true } }),
      'PAN-3',
    )).toBeNull();
    expect(noAgentPrNotice(derived({ state: 'closed' }), 'PAN-4')).toBeNull();
    expect(noAgentPrNotice(derived({ pr: undefined }), 'PAN-5')).toBeNull();
    expect(noAgentPrNotice(undefined, 'PAN-6')).toBeNull();
  });
});
