import { afterEach, describe, expect, it } from 'vitest';

import {
  isResourcesViewerActive,
  markResourcesViewerActive,
  resetResourcesViewerActivityForTests,
} from '../../../../src/dashboard/server/routes/resources/viewer-activity.js';

/** PAN-6438: the last-viewer clock the snapshot service and disk collector share. */
describe('resources viewer activity', () => {
  afterEach(() => {
    resetResourcesViewerActivityForTests();
  });

  it('is inactive when no viewer was ever marked', () => {
    expect(isResourcesViewerActive(90_000)).toBe(false);
  });

  it('stays active for one TTL after a viewer and goes inactive at the TTL', () => {
    const t = 1_000_000;
    const ttl = 90_000;
    markResourcesViewerActive(t);
    expect(isResourcesViewerActive(ttl, t + ttl - 1)).toBe(true);
    expect(isResourcesViewerActive(ttl, t + ttl)).toBe(false);
  });

  it('returns null on the first mark and the previous time on the next', () => {
    expect(markResourcesViewerActive(5_000)).toBeNull();
    expect(markResourcesViewerActive(8_000)).toBe(5_000);
  });

  it('forgets the viewer after the test reset', () => {
    markResourcesViewerActive(1_000);
    resetResourcesViewerActivityForTests();
    expect(isResourcesViewerActive(90_000, 1_001)).toBe(false);
  });
});
