import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BROWSER_GUEST_RECOVERY_TIMEOUT_MS,
  BROWSER_GUEST_VALIDATION_RETRY_DELAY_MS,
  createBrowserPageGuestRecovery,
} from '../browser-page-guest-recovery.js';

function makeRecovery(overrides: Partial<Parameters<typeof createBrowserPageGuestRecovery>[0]> = {}) {
  let pending = false;
  const options = {
    page: { reload: vi.fn(async () => undefined) },
    browserPageExists: () => true,
    shouldValidate: () => true,
    isCurrentWebview: () => true,
    isPending: () => pending,
    setPending: (next: boolean) => {
      pending = next;
    },
    validateRegistration: vi.fn(async (): Promise<boolean | null> => true),
    replaceGuest: vi.fn(async () => undefined),
    onReplacementReady: vi.fn(),
    onRecoveryFailed: vi.fn(),
    onRecoverySucceeded: vi.fn(),
    ...overrides,
  };
  return { options, recovery: createBrowserPageGuestRecovery(options) };
}

describe('browser page guest recovery (PAN-6037)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('fails recovery once after three rejected validations, one second apart', async () => {
    const { options, recovery } = makeRecovery({
      validateRegistration: vi.fn(async (): Promise<boolean | null> => {
        throw new Error('page is gone');
      }),
    });
    recovery.validateAfterResume();
    await vi.advanceTimersByTimeAsync(0);
    expect(options.validateRegistration).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BROWSER_GUEST_VALIDATION_RETRY_DELAY_MS);
    await vi.advanceTimersByTimeAsync(BROWSER_GUEST_VALIDATION_RETRY_DELAY_MS);
    expect(options.validateRegistration).toHaveBeenCalledTimes(3);
    expect(options.onRecoveryFailed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * BROWSER_GUEST_VALIDATION_RETRY_DELAY_MS);
    expect(options.onRecoveryFailed).toHaveBeenCalledTimes(1);
  });

  it('reports success when the page answers', async () => {
    const { options, recovery } = makeRecovery();
    recovery.validateAfterResume();
    await vi.advanceTimersByTimeAsync(0);
    expect(options.onRecoverySucceeded).toHaveBeenCalledTimes(1);
  });

  it('replaces the page when validation says it is not registered', async () => {
    const { options, recovery } = makeRecovery({
      validateRegistration: vi.fn(async (): Promise<boolean | null> => false),
    });
    recovery.validateAfterResume();
    await vi.advanceTimersByTimeAsync(0);
    expect(options.replaceGuest).toHaveBeenCalledTimes(1);
    expect(options.onReplacementReady).toHaveBeenCalledTimes(1);
  });

  it('replaces the page when reloading a crashed renderer rejects', async () => {
    const { options, recovery } = makeRecovery({
      page: { reload: vi.fn(async () => Promise.reject(new Error('Target crashed'))) },
    });
    recovery.recoverRenderer();
    await vi.advanceTimersByTimeAsync(0);
    expect(options.page.reload).toHaveBeenCalledTimes(1);
    expect(options.replaceGuest).toHaveBeenCalledTimes(1);
    expect(options.onReplacementReady).toHaveBeenCalledTimes(1);
  });

  it('fails a renderer recovery that does not finish within the recovery timeout', async () => {
    const { options, recovery } = makeRecovery();
    recovery.recoverRenderer();
    await vi.advanceTimersByTimeAsync(BROWSER_GUEST_RECOVERY_TIMEOUT_MS);
    expect(options.onRecoveryFailed).toHaveBeenCalledTimes(1);
  });
});
