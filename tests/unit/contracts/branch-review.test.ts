import { describe, expect, it } from 'vitest';
import { BRANCH_REVIEW_PATHNAME, branchReviewPath } from '@overdeck/contracts';

describe('branchReviewPath', () => {
  it('builds the full query in a fixed key order and encodes slashes', () => {
    expect(branchReviewPath({ repo: '/r', head: 'feat/x', base: 'main', mode: 'three-dot' })).toBe(
      '/review?repo=%2Fr&diffBase=main&diffHead=feat%2Fx&diffMode=three-dot',
    );
  });

  it('puts project first when every field is given', () => {
    expect(branchReviewPath({ mode: 'two-dot', head: 'h', base: 'b', repo: 'r', project: 'p' })).toBe(
      '/review?project=p&repo=r&diffBase=b&diffHead=h&diffMode=two-dot',
    );
  });

  it('builds a project-only path', () => {
    expect(branchReviewPath({ project: 'p' })).toBe('/review?project=p');
  });

  it('returns the bare pathname for an empty input', () => {
    expect(branchReviewPath({})).toBe('/review');
  });

  it('omits empty-string fields', () => {
    expect(branchReviewPath({ project: '', repo: '', base: '', head: '' })).toBe('/review');
    expect(branchReviewPath({ project: '', repo: '/r', base: '', head: 'x' })).toBe('/review?repo=%2Fr&diffHead=x');
  });

  it('encodes spaces', () => {
    expect(branchReviewPath({ repo: '/my repo' })).toBe('/review?repo=%2Fmy+repo');
  });
});

describe('@overdeck/contracts barrel', () => {
  it('exports the branch review pathname and builder', () => {
    expect(BRANCH_REVIEW_PATHNAME).toBe('/review');
    expect(typeof branchReviewPath).toBe('function');
  });
});
