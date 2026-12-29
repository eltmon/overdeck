/** PAN-7826: the phone app offers its own settings screen to the shared `/m` screens. */
import { expect, it, vi } from 'vitest';

import { createPhoneCapabilities } from '../phoneCapabilities';

it('offers openSettings', () => {
  const openSettings = vi.fn();
  const capabilities = createPhoneCapabilities('desk', 'env-1', { openSettings, openMachines: vi.fn() });
  expect(capabilities.machineLabel).toBe('desk');
  capabilities.openSettings?.();
  expect(openSettings).toHaveBeenCalledTimes(1);
});
