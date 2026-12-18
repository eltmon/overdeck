import { describe, expect, it } from 'vitest';
import { DEFAULT_QUERY_CLIENT_OPTIONS, isNetworkError } from '../queryClientOptions';

describe('DEFAULT_QUERY_CLIENT_OPTIONS (PAN-6446)', () => {
  it('makes polling opt-in per query', () => {
    expect(DEFAULT_QUERY_CLIENT_OPTIONS.queries.refetchInterval).toBe(false);
    expect(DEFAULT_QUERY_CLIENT_OPTIONS.queries.refetchIntervalInBackground).toBe(false);
    expect(DEFAULT_QUERY_CLIENT_OPTIONS.queries.staleTime).toBe(30_000);
  });

  it('retries network errors up to three times and nothing else', () => {
    const { retry } = DEFAULT_QUERY_CLIENT_OPTIONS.queries;
    expect(retry(0, new TypeError('Failed to fetch'))).toBe(true);
    expect(retry(3, new TypeError('Failed to fetch'))).toBe(false);
    expect(retry(0, new Error('HTTP 500'))).toBe(false);
    expect(DEFAULT_QUERY_CLIENT_OPTIONS.mutations.retry(0, new TypeError('NetworkError when attempting to fetch resource.'))).toBe(true);
  });

  it('caps the mutation retry delay at 8 s', () => {
    expect(DEFAULT_QUERY_CLIENT_OPTIONS.mutations.retryDelay(0)).toBe(1000);
    expect(DEFAULT_QUERY_CLIENT_OPTIONS.mutations.retryDelay(10)).toBe(8000);
  });

  it('recognizes only TypeError network failures', () => {
    expect(isNetworkError(new TypeError('Network request failed'))).toBe(true);
    expect(isNetworkError(new TypeError('x is not a function'))).toBe(false);
    expect(isNetworkError('Failed to fetch')).toBe(false);
  });
});
