/**
 * PAN-5687: callers build `${getDashboardApiUrl()}/api/…`, so a configured URL ending in '/'
 * must not produce '//api/…'.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDashboardApiUrl } from '../../../src/lib/config.js';

afterEach(() => { vi.unstubAllEnvs(); });

describe('getDashboardApiUrl (PAN-5687)', () => {
  it('drops trailing slashes from a configured dashboard URL', () => {
    vi.stubEnv('OVERDECK_DASHBOARD_URL', 'http://127.0.0.1:3011/');
    expect(getDashboardApiUrl()).toBe('http://127.0.0.1:3011');
    vi.stubEnv('OVERDECK_DASHBOARD_URL', '');
    vi.stubEnv('DASHBOARD_URL', 'https://dash.example//');
    expect(getDashboardApiUrl()).toBe('https://dash.example');
  });
});
