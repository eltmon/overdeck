import { describe, expect, it, vi } from 'vitest';
import { openNeedsYouTarget, targetHostLabel } from '../needsYouTarget';

describe('openNeedsYouTarget', () => {
  it('opens an external target in a new tab', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const target = 'https://linear.app/x/issue/MIN-1157';

    openNeedsYouTarget(target);

    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith(target, '_blank', 'noopener,noreferrer');
    openSpy.mockRestore();
  });

  it('opens a same-origin target in a new tab without navigating the current page', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const pathnameBefore = window.location.pathname;
    const target = `${window.location.origin}/api/conversations/x/export`;

    openNeedsYouTarget(target);

    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith(target, '_blank', 'noopener,noreferrer');
    expect(window.location.pathname).toBe(pathnameBefore);
    openSpy.mockRestore();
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
