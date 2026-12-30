import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const cliproxy = vi.hoisted(() => ({
  isCliproxyRunning: vi.fn(async () => false), isCliproxyInstalled: vi.fn(() => false), isCliproxyUpToDate: vi.fn(async () => false),
  restartCliproxy: vi.fn(async () => undefined), readPidFile: vi.fn(() => null),
}));
vi.mock('../../../../lib/cliproxy.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../../../lib/cliproxy.js')>()), ...cliproxy }));

const need = vi.hoisted(() => ({ cliproxyNeeded: vi.fn(async () => true) }));
vi.mock('../../services/cliproxy-need.js', () => need);

import { resetDataModeForTests, setDataModeState } from '../../../../lib/network/data-mode.js';
import { beginStartHold, heldStart, releaseStartHold, resetStartHoldForTests } from '../../../../lib/network/start-hold.js';
import { refreshStatus, startCliproxyWatchdog } from '../cliproxy.js';

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  setDataModeState({ setting: 'auto', low: true, reason: 'iPhone hotspot' });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetStartHoldForTests();
  resetDataModeForTests();
});

it('downloads no CLIProxy in low-data mode until the operator resumes what the start held (PAN-7396)', async () => {
  beginStartHold('iPhone hotspot');
  startCliproxyWatchdog();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(cliproxy.restartCliproxy).not.toHaveBeenCalled();
  expect(heldStart()!.items).toEqual([{ kind: 'download', id: 'cliproxy', label: 'CLIProxy download', issueId: null }]);
  releaseStartHold();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(cliproxy.restartCliproxy).toHaveBeenCalledTimes(1);
});

it('restarts an installed, current CLIProxy in low-data mode: that needs no network', async () => {
  cliproxy.isCliproxyInstalled.mockReturnValue(true);
  cliproxy.isCliproxyUpToDate.mockResolvedValue(true);
  beginStartHold('iPhone hotspot');
  startCliproxyWatchdog();
  await vi.advanceTimersByTimeAsync(0);
  expect(cliproxy.restartCliproxy).toHaveBeenCalledTimes(1);
  expect(heldStart()!.items).toEqual([]);
});

it('leaves a CLIProxy alone that no model on Windows has needed yet, and then supervises it (PAN-8131)', async () => {
  setDataModeState({ setting: 'auto', low: false, reason: null });
  cliproxy.isCliproxyInstalled.mockReturnValue(false);
  need.cliproxyNeeded.mockResolvedValue(false);
  startCliproxyWatchdog();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(cliproxy.restartCliproxy).not.toHaveBeenCalled();
  expect(console.log).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();

  cliproxy.isCliproxyInstalled.mockReturnValue(true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(cliproxy.restartCliproxy).toHaveBeenCalledTimes(1);
});

it.each([
  ['installs a missing CLIProxy that a model needs', { installed: false, needed: true }, 1],
  ['leaves a missing CLIProxy alone that no model needs', { installed: false, needed: false }, 0],
  ['restarts an installed CLIProxy that ended, also when no model needs it', { installed: true, needed: false }, 1],
])('%s (PAN-8132)', async (_name, { installed, needed }, restarts) => {
  setDataModeState({ setting: 'auto', low: false, reason: null });
  cliproxy.isCliproxyInstalled.mockReturnValue(installed);
  cliproxy.isCliproxyUpToDate.mockResolvedValue(installed);
  need.cliproxyNeeded.mockResolvedValue(needed);
  startCliproxyWatchdog();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(cliproxy.restartCliproxy).toHaveBeenCalledTimes(restarts);
  expect(await refreshStatus()).toMatchObject({ running: false, needed });
});
