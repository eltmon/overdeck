import { afterEach, describe, expect, it } from 'vitest';

import {
  applyPartitionPermissions,
  clearAllSessionDecisions,
  clearSessionDecisions,
  permissionDecision,
  sessionDecision,
  setSessionDecision,
} from '../site-permissions.js';
import { FakeContext, memorySitePermissions } from './browser-host-fakes.js';

// PAN-6044 WI-11: decisions applied to a partition with Playwright grants (§5.9, D-7).

afterEach(() => clearAllSessionDecisions());

describe('applyPartitionPermissions', () => {
  it('clears, grants the clipboard-write baseline, then one grant per allow; a block grants nothing', async () => {
    const store = memorySitePermissions();
    await store.setPermission('p-1', 'https://meet.test', 'camera', 'allow');
    await store.setPermission('p-1', 'https://meet.test', 'microphone', 'block');
    await store.setPermission('p-1', 'https://maps.test', 'geolocation', 'allow');
    await store.setPermission('p-2', 'https://other.test', 'camera', 'allow');
    const context = new FakeContext();

    await applyPartitionPermissions(context as never, 'p-1', store);

    expect(context.grants).toEqual([
      'clear',
      { permissions: ['clipboard-write'] },
      { permissions: ['camera'], origin: 'https://meet.test' },
      { permissions: ['geolocation'], origin: 'https://maps.test' },
    ]);
  });

  it('includes session allows, and a session block overrides a stored allow', async () => {
    const store = memorySitePermissions();
    await store.setPermission('p-1', 'https://meet.test', 'camera', 'allow');
    setSessionDecision('p-1', 'https://meet.test', 'camera', 'block');
    setSessionDecision('p-1', 'https://notify.test', 'notifications', 'allow');
    const context = new FakeContext();
    await applyPartitionPermissions(context as never, 'p-1', store);
    expect(context.grants).toEqual([
      'clear',
      { permissions: ['clipboard-write'] },
      { permissions: ['notifications'], origin: 'https://notify.test' },
    ]);
  });
});

describe('session decisions', () => {
  it('are read before stored rows and end when the partition closes', async () => {
    const store = memorySitePermissions();
    await store.setPermission('p-1', 'https://a.test', 'camera', 'allow');
    expect(await permissionDecision('p-1', 'https://a.test', 'camera', store)).toBe('allow');
    setSessionDecision('p-1', 'https://a.test', 'camera', 'block');
    expect(await permissionDecision('p-1', 'https://a.test', 'camera', store)).toBe('block');
    clearSessionDecisions('p-1');
    expect(sessionDecision('p-1', 'https://a.test', 'camera')).toBeNull();
    expect(await permissionDecision('p-1', 'https://a.test', 'camera', store)).toBe('allow');
    expect(await permissionDecision('p-1', 'https://b.test', 'camera', store)).toBeNull();
  });
});
