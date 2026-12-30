import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const cliproxy = vi.hoisted(() => ({
  isCliproxyRunning: vi.fn(async () => false), isCliproxyInstalled: vi.fn(() => false), isCliproxyUpToDate: vi.fn(async () => false),
  restartCliproxy: vi.fn(async () => undefined), readPidFile: vi.fn(() => null), cliproxyWaitsForModel: vi.fn(() => false),
}));
vi.mock('../../../../lib/cliproxy.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../../../lib/cliproxy.js')>()), ...cliproxy }));

import { resetDataModeForTests, setDataModeState } from '../../../../lib/network/data-mode.js';
import { beginStartHold, heldStart, releaseStartHold, resetStartHoldForTests } from '../../../../lib/network/start-hold.js';
import { startCliproxyWatchdog } from '../cliproxy.js';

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
  cliproxy.cliproxyWaitsForModel.mockReturnValue(true);
  startCliproxyWatchdog();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(cliproxy.restartCliproxy).not.toHaveBeenCalled();
  expect(console.log).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();

  cliproxy.isCliproxyInstalled.mockReturnValue(true);
  cliproxy.cliproxyWaitsForModel.mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(cliproxy.restartCliproxy).toHaveBeenCalledTimes(1);
});

it('still downloads and starts a missing CLIProxy on Linux and macOS', async () => {
  setDataModeState({ setting: 'auto', low: false, reason: null });
  cliproxy.isCliproxyInstalled.mockReturnValue(false);
  cliproxy.isCliproxyUpToDate.mockResolvedValue(false);
  startCliproxyWatchdog();
  await vi.advanceTimersByTimeAsync(0);
  expect(cliproxy.restartCliproxy).toHaveBeenCalledTimes(1);
});
