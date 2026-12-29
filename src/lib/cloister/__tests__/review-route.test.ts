import { describe, expect, it } from 'vitest';

import { reviewRouteRoles, reviewRouteRule, type ReviewRouteRuleInput } from '../review-route.js';

const LANES = ['security', 'correctness', 'performance', 'requirements'];

describe('reviewRouteRule (PAN-7867)', () => {
  const project = { source: 'project', mode: 'full' } as const;
  const global = { source: 'global', mode: 'full' } as const;

  it.each<[string, ReviewRouteRuleInput]>([
    ['deft', { mode: 'deft', configured: null }],
    ['strike', { mode: 'quick', reviewKind: 'strike', configured: null }],
    ['request', { mode: 'full', requestedMode: 'full', configured: null }],
    ['project-config', { mode: 'full', configured: project }],
    ['global-config', { mode: 'full', configured: global }],
    ['default', { mode: 'quick', configured: null }],
    ['unknown', { mode: 'full', configured: null }],
  ])('names the rule %s', (rule, input) => {
    expect(reviewRouteRule(input)).toBe(rule);
  });

  it('takes the first rule that matches', () => {
    // Deft before a strike, a strike before the mode it carries, a request before the files.
    expect(reviewRouteRule({ mode: 'deft', reviewKind: 'strike', requestedMode: 'quick', configured: project })).toBe('deft');
    expect(reviewRouteRule({ mode: 'quick', reviewKind: 'strike', requestedMode: 'quick', configured: project })).toBe('strike');
    expect(reviewRouteRule({ mode: 'full', reviewKind: 'feature', requestedMode: 'full', configured: project })).toBe('request');
  });

  it('is unknown when the file that sets a mode sets another one than the mode that runs', () => {
    expect(reviewRouteRule({ mode: 'quick', configured: project })).toBe('unknown');
    expect(reviewRouteRule({ mode: 'none', configured: global })).toBe('unknown');
  });
});

describe('reviewRouteRoles (PAN-7867)', () => {
  it('chooses the reviewers each mode runs and skips every other role', () => {
    expect(reviewRouteRoles('quick')).toEqual({ chosen: ['combined'], skipped: [...LANES, 'synthesis'] });
    expect(reviewRouteRoles('full')).toEqual({ chosen: [...LANES, 'synthesis'], skipped: ['combined'] });
    for (const mode of ['none', 'deft'] as const) {
      expect(reviewRouteRoles(mode)).toEqual({ chosen: [], skipped: ['combined', ...LANES, 'synthesis'] });
    }
  });
});
