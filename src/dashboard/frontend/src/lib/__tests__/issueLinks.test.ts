import { describe, expect, it } from 'vitest';

import { githubCompareUrl, isSamePage } from '../issueLinks';

describe('githubCompareUrl (PAN-5246)', () => {
  it('githubCompareUrl builds the compare link for a GitHub issue URL', () => {
    expect(githubCompareUrl('https://github.com/eltmon/overdeck/issues/1661', 'feature/pan-1661'))
      .toBe('https://github.com/eltmon/overdeck/compare/main...feature%2Fpan-1661?expand=1');
  });

  it('returns null for a non-GitHub tracker URL and for null', () => {
    expect(githubCompareUrl('https://linear.app/acme/issue/MIN-1', 'feature/min-1')).toBeNull();
    expect(githubCompareUrl(null, 'feature/pan-1')).toBeNull();
  });
});

describe('isSamePage (PAN-8089)', () => {
  const page = 'https://github.com/eltmon/overdeck/issues/1';

  it.each([
    page, `${page}/`, `${page}#issuecomment-5`, `${page}?tab=1`, 'https://GitHub.com/Eltmon/Overdeck/issues/1',
  ])('takes %s for the page of the issue', (link) => {
    expect(isSamePage(link, page)).toBe(true);
  });

  it.each([
    'https://github.com/eltmon/overdeck/pull/1', 'https://github.com/eltmon/overdeck/issues/11',
    'http://github.com/eltmon/overdeck/issues/1', 'https://example.test/eltmon/overdeck/issues/1', 'not a link',
  ])('takes %s for another page', (link) => {
    expect(isSamePage(link, page)).toBe(false);
  });

  it('is false without a page of the issue', () => {
    expect(isSamePage(page, null)).toBe(false);
  });
});
