import { describe, expect, it } from 'vitest';
import { isParsableNeedsYouTarget, targetHostLabel } from '../needsYouTarget';

describe('isParsableNeedsYouTarget', () => {
  it('is true for a parseable URL and false for a malformed one', () => {
    expect(isParsableNeedsYouTarget('https://linear.app/x')).toBe(true);
    expect(isParsableNeedsYouTarget('https://%')).toBe(false);
  });
});

describe('targetHostLabel', () => {
  it('returns Open <hostname> for a parseable URL', () => {
    expect(targetHostLabel('https://linear.app/x')).toBe('Open linear.app');
  });

  it('returns Open link without throwing for a URL that does not parse', () => {
    expect(() => targetHostLabel('https://%')).not.toThrow();
    expect(targetHostLabel('https://%')).toBe('Open link');
  });
});
