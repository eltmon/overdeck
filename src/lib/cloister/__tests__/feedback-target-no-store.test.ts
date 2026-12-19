import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// PAN-6687: prove the no-store CLI path for real — activity-logger.js is NOT
// mocked here. With no provider wired, emitActivityEntryOncePortable falls
// through to createDeaconEventClient(...).appendOnce, which this file mocks
// so the test never reaches a real socket.
const deacon = vi.hoisted(() => ({
  appendOnce: vi.fn(async () => 'appended' as const),
  createClient: vi.fn(),
}));
deacon.createClient.mockImplementation(() => ({ appendOnce: deacon.appendOnce }));
vi.mock('../deacon-event-client.js', () => ({
  createDeaconEventClient: deacon.createClient,
}));

import { setActivityEventStoreProvider } from '../../activity-logger.js';
import { surfaceIssueFeedbackNeedsYou } from '../feedback-target.js';

describe('surfaceIssueFeedbackNeedsYou — no activity store wired (PAN-6687)', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    deacon.createClient.mockImplementation(() => ({ appendOnce: deacon.appendOnce }));
    deacon.appendOnce.mockImplementation(async () => 'appended' as const);
    setActivityEventStoreProvider(null);
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('posts the activity.entry event to the dashboard append-once route with the given key', async () => {
    await surfaceIssueFeedbackNeedsYou(
      'PAN-9999',
      'no live feedback target',
      { runId: 'r1' },
      { id: 'k1' },
    );

    expect(deacon.appendOnce).toHaveBeenCalledTimes(1);
    expect(deacon.appendOnce).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'activity.entry',
        payload: expect.objectContaining({
          id: 'k1',
          issueId: 'PAN-9999',
          message: 'PAN-9999 needs you: no live feedback target',
          level: 'warn',
          audience: 'feed',
          needsYou: true,
          source: 'cloister',
          details: JSON.stringify({ runId: 'r1' }),
        }),
      }),
      'k1',
    );
  });

  it('resolves undefined and warns when the append-once call reports failed', async () => {
    deacon.appendOnce.mockImplementationOnce(async () => 'failed' as const);

    await expect(
      surfaceIssueFeedbackNeedsYou('PAN-9999', 'no live feedback target', {}, { id: 'k1' }),
    ).resolves.toBeUndefined();

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Could not tell the dashboard'));
  });

  it('resolves undefined without throwing when createDeaconEventClient throws', async () => {
    deacon.createClient.mockImplementationOnce(() => { throw new Error('no dashboard url'); });

    await expect(
      surfaceIssueFeedbackNeedsYou('PAN-9999', 'no live feedback target', {}, { id: 'k1' }),
    ).resolves.toBeUndefined();
  });
});
