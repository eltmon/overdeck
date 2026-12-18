import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// PAN-5805: the scheduler hands the scan to the dashboard db worker; mock the
// chunked scan runner (PAN-6484) so no worker, DB or filesystem is touched.
// Reset modules between tests so the module-level singleton state (timers,
// running flag) starts clean.
vi.mock('../conversation-scan-chunks.js', () => ({
  runChunkedConversationScan: vi.fn().mockResolvedValue({ inserted: 0, updated: 0, skipped: 0, errors: 0, durationMs: 12 }),
}));

// PAN-5974: the boot pass reads host CPU pressure; never read the real host.
vi.mock('../../../../lib/cloister/cpu-pressure.js', () => ({
  assessCpuPressure: vi.fn(),
}));

const SATURATED = { saturated: true, signal: 'psi-some-avg60', reading: 54.09, threshold: 50, psiSomeAvg10: 46.76 } as const;
const IDLE = { saturated: false, signal: 'psi-some-avg60', reading: 10.47, threshold: 50, psiSomeAvg10: 6.44 } as const;

describe('conversation rescan scheduler', () => {
  let startConversationRescanScheduler: typeof import('../conversation-rescan-scheduler.js').startConversationRescanScheduler;
  let stopConversationRescanScheduler: typeof import('../conversation-rescan-scheduler.js').stopConversationRescanScheduler;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.resetModules();
    ({ startConversationRescanScheduler, stopConversationRescanScheduler } = await import('../conversation-rescan-scheduler.js'));
  });

  afterEach(async () => {
    await stopConversationRescanScheduler();
    vi.useRealTimers();
  });

  const getScan = async () => {
    const scanChunks = await import('../conversation-scan-chunks.js');
    return vi.mocked(scanChunks.runChunkedConversationScan);
  };

  const getPressure = async () => {
    const cpu = await import('../../../../lib/cloister/cpu-pressure.js');
    return vi.mocked(cpu.assessCpuPressure);
  };

  beforeEach(async () => {
    (await getPressure()).mockResolvedValue(IDLE);
  });

  it('runs a boot pass after the startup delay and then on the interval', async () => {
    const scan = await getScan();
    startConversationRescanScheduler();

    expect(scan).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(45_000);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledWith({ mode: 'system' }, expect.any(Object));

    // 6h interval: first tick at +6h after start.
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it('skips a run when the previous one is still in flight', async () => {
    const scan = await getScan();
    let releaseScan: (() => void) | null = null;
    scan.mockImplementationOnce(() => new Promise((resolve) => {
      releaseScan = () => resolve({ inserted: 1, updated: 0, skipped: 0, errors: 0, durationMs: 5 });
    }));

    startConversationRescanScheduler();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(scan).toHaveBeenCalledTimes(1);

    // Interval fires while the first pass is still pending.
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    expect(scan).toHaveBeenCalledTimes(1);

    releaseScan?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(releaseScan).not.toBeNull();
  });

  it('survives a failing scan and keeps the schedule', async () => {
    const scan = await getScan();
    scan.mockRejectedValueOnce(new Error('db locked'));

    startConversationRescanScheduler();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(scan).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it('defers the boot pass while host CPU is saturated and runs it once pressure clears (PAN-5974)', async () => {
    const scan = await getScan();
    const pressure = await getPressure();
    pressure
      .mockResolvedValueOnce(SATURATED)
      .mockResolvedValueOnce(SATURATED)
      .mockResolvedValueOnce(SATURATED);

    startConversationRescanScheduler();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(scan).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(scan).not.toHaveBeenCalled();
    expect(pressure).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledWith({ mode: 'system' }, expect.any(Object));
  });

  it('runs the boot pass anyway after 15 minutes of saturation', async () => {
    const scan = await getScan();
    (await getPressure()).mockResolvedValue(SATURATED);

    startConversationRescanScheduler();
    await vi.advanceTimersByTimeAsync(45_000 + 14 * 60_000 + 59_000);
    expect(scan).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('runs the boot pass when CPU pressure cannot be read', async () => {
    const scan = await getScan();
    (await getPressure()).mockRejectedValue(new Error('config unreadable'));

    startConversationRescanScheduler();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('cancels a deferred boot pass on stop', async () => {
    const scan = await getScan();
    (await getPressure()).mockResolvedValue(SATURATED);

    startConversationRescanScheduler();
    await vi.advanceTimersByTimeAsync(45_000);
    await stopConversationRescanScheduler();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(scan).not.toHaveBeenCalled();
  });
});
