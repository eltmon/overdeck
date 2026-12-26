import { describe, expect, it } from 'vitest';

import { DEFAULT_CONFIG } from '../../config-yaml/defaults.js';
import { stripProjectSecurity } from '../../config-yaml/load.js';
import { DEFAULT_NORMALIZED_GITHUB_READER, normalizeGitHubReaderConfig } from '../config.js';

describe('github_reader (PAN-6698 WI-14)', () => {
  it('serves by default, with budgets that only warn', () => {
    expect(DEFAULT_CONFIG.githubReader).toEqual({ mode: 'serve', essential: false, budgets: 'warn' });
  });

  it('takes the known values and keeps the current one for anything else', () => {
    const fold = (raw: unknown) => normalizeGitHubReaderConfig(raw as never, DEFAULT_NORMALIZED_GITHUB_READER);
    expect(fold({ mode: 'off', essential: true, budgets: 'enforce' })).toEqual({ mode: 'off', essential: true, budgets: 'enforce' });
    expect(fold({ mode: 'of', essential: 'yes', budgets: 3 })).toEqual(DEFAULT_NORMALIZED_GITHUB_READER);
    expect(fold(null)).toEqual(DEFAULT_NORMALIZED_GITHUB_READER);
    expect(fold(undefined)).toEqual(DEFAULT_NORMALIZED_GITHUB_READER);
  });

  it('reads the former `shadow` as `serve` (PAN-7396)', () => {
    expect(normalizeGitHubReaderConfig({ mode: 'shadow' }, { ...DEFAULT_NORMALIZED_GITHUB_READER, mode: 'off' }).mode).toBe('serve');
  });

  it('is never taken from a project file', () => {
    expect(stripProjectSecurity({ github_reader: { mode: 'serve' } })).toEqual({});
  });
});
