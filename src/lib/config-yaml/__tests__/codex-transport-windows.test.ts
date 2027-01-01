/** PAN-8322: on Windows only the app-server host keeps the copy of a Codex sign-in in step. */
import { afterEach, expect, it, vi } from 'vitest';

import { mergeConfigs } from '../merge.js';

afterEach(() => { vi.restoreAllMocks(); });

it.each([['win32', 'app-server'], ['linux', 'tui'], ['darwin', 'tui']] as const)('codex.transport: tui on %s runs %s', (platform, transport) => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
  expect(mergeConfigs({ codex: { transport: 'tui' } }).config.codex.transport).toBe(transport);
});
