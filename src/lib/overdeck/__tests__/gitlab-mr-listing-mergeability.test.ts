/**
 * PAN-5825: `mrFromGlabRow` reads `mergeable` from the shared GitLab
 * merge-status classifier, so it never disagrees with `pr-facts.ts`'s
 * `gitLabFacts` about the same MR.
 */
import { describe, expect, it } from 'vitest';

import { mrFromGlabRow } from '../gitlab-mr-listing.js';

describe('mrFromGlabRow mergeability (PAN-5825)', () => {
  it.each(['unchecked', 'checking', 'ci_still_running', 'discussions_not_resolved', 'not_approved'])(
    '%s maps to mergeable: null',
    (status) => {
      expect(mrFromGlabRow({ iid: 7, state: 'opened', detailed_merge_status: status })?.mergeable).toBeNull();
    },
  );

  it('conflict maps to mergeable: false', () => {
    expect(mrFromGlabRow({ iid: 7, state: 'opened', detailed_merge_status: 'conflict' })?.mergeable).toBe(false);
  });

  it('mergeable maps to mergeable: true', () => {
    expect(mrFromGlabRow({ iid: 7, state: 'opened', detailed_merge_status: 'mergeable' })?.mergeable).toBe(true);
  });

  it('has_conflicts: true overrides to mergeable: false', () => {
    expect(mrFromGlabRow({ iid: 7, state: 'opened', has_conflicts: true })?.mergeable).toBe(false);
  });
});
