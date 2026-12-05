import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanUsageResetCredits } from '@overdeck/contracts';

import { readPendingRedeemKey, ResetCreditsBlock } from '../ResetCreditsBlock';
import { PLAN_USAGE_PREFS_KEY, writePlanUsagePrefs } from '../usePlanUsagePrefs';
import { NOW, account, provider } from './fixtures';

// PAN-6058 WI-19: reset credits and the confirm dialog. fetch is mocked; nothing reaches a real account.

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' }) }));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fetchMock = vi.fn(async () => Response.json({ outcome: 'reset', message: 'Reset applied. Your Codex windows have cleared.', snapshot: null }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  window.localStorage.removeItem(PLAN_USAGE_PREFS_KEY);
  window.sessionStorage.clear();
});

function credits(availableCount: number, redeemable: boolean): PlanUsageResetCredits {
  const expiresAt = new Date(NOW + (2 * 1440 + 180) * 60_000).toISOString();
  return {
    availableCount, nextExpiresAt: availableCount > 0 ? expiresAt : null, redeemable, checkedAt: new Date(NOW).toISOString(),
    options: availableCount > 0 ? [{ kind: 'full', label: 'Full reset', availableCount, expiresAt }] : [],
  };
}

function renderCodex(count = 2, readOnly = false) {
  const native = account({ key: 'codex:native', resetCredits: credits(count, true) });
  return render(<ResetCreditsBlock provider={provider('codex', [native])} account={native} nowMs={NOW} readOnly={readOnly} />);
}

function sentKeys(): string[] {
  return fetchMock.mock.calls.map((call) => (JSON.parse(String((call[1] as RequestInit).body)) as { idempotencyKey: string }).idempotencyKey);
}

describe('ResetCreditsBlock (PAN-6058)', () => {
  it('shows Claude credits only when banked, with no button', () => {
    const none = account({ key: 'claude:native', resetCredits: credits(0, false) });
    const { container } = render(<ResetCreditsBlock provider={provider('claude', [none])} account={none} nowMs={NOW} />);
    expect(container.innerHTML).toBe('');
    cleanup();
    const two = account({ key: 'claude:native', resetCredits: credits(2, false) });
    render(<ResetCreditsBlock provider={provider('claude', [two])} account={two} nowMs={NOW} />);
    const block = screen.getByTestId('plan-usage-reset-credits');
    expect(block.textContent).toContain('2 reset credits banked');
    expect(block.textContent).toContain('Overdeck shows them only.');
    expect(block.querySelectorAll('button')).toHaveLength(0);
  });

  it('confirms, then sends one redeem for codex:native with a UUID key and toasts the message', async () => {
    renderCodex();
    expect(screen.getByTestId('plan-usage-reset-credits').textContent).toContain('2 rate-limit resets available');
    fireEvent.click(screen.getByRole('button', { name: 'Reset now' }));
    const dialog = screen.getByRole('dialog', { name: 'Reset Codex limits?' });
    expect(dialog.textContent).toContain('You have 2');
    expect(dialog.textContent).not.toContain('@');
    fireEvent.click(screen.getAllByRole('button', { name: 'Reset now' }).at(-1)!);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Reset applied. Your Codex windows have cleared.'));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/plan-usage/reset-credits/redeem');
    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))).toMatchObject({ accountKey: 'codex:native' });
    expect(sentKeys()[0]).toMatch(UUID);
    expect(screen.queryByRole('dialog', { name: 'Reset Codex limits?' })).toBeNull();
  });

  it('retries a request Codex did not answer with the same key', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'Codex did not answer. Retry uses the same request, so a second credit is never used.', retryable: true }, { status: 504 }));
    renderCodex();
    fireEvent.click(screen.getByRole('button', { name: 'Reset now' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Reset now' }).at(-1)!);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const [first, second] = sentKeys();
    expect(second).toBe(first);
  });

  it('keeps an unanswered attempt\'s key through Cancel, so the next Reset now reuses it (review)', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'Codex did not answer. Retry uses the same request, so a second credit is never used.', retryable: true }, { status: 504 }));
    renderCodex();
    fireEvent.click(screen.getByRole('button', { name: 'Reset now' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Reset now' }).at(-1)!);
    await screen.findByRole('button', { name: 'Retry' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset now' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Reset now' }).at(-1)!);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const [first, second] = sentKeys();
    expect(second).toBe(first);
  });

  it('reuses an unanswered attempt\'s key after the block unmounts and mounts again (security review)', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'Codex did not answer. Retry uses the same request, so a second credit is never used.', retryable: true }, { status: 504 }));
    const first = renderCodex();
    fireEvent.click(screen.getByRole('button', { name: 'Reset now' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Reset now' }).at(-1)!);
    await screen.findByRole('button', { name: 'Retry' });
    first.unmount();
    expect(readPendingRedeemKey('codex:native')).toBe(sentKeys()[0]);

    renderCodex();
    fireEvent.click(screen.getByRole('button', { name: 'Reset now' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Reset now' }).at(-1)!);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(sentKeys()[1]).toBe(sentKeys()[0]);
    await waitFor(() => expect(readPendingRedeemKey('codex:native')).toBeNull());
  });

  it('skips the dialog after Don\'t ask again, and asks again once the setting is back on', async () => {
    renderCodex();
    fireEvent.click(screen.getByRole('button', { name: 'Reset now' }));
    fireEvent.click(screen.getByRole('checkbox', { name: "Don't ask again" }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Reset now' }).at(-1)!);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole('button', { name: 'Reset now' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('dialog', { name: 'Reset Codex limits?' })).toBeNull();
    expect(sentKeys()[1]).not.toBe(sentKeys()[0]);

    writePlanUsagePrefs({ confirmResetCredit: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Reset now' }));
    expect(screen.getByRole('dialog', { name: 'Reset Codex limits?' })).toBeTruthy();
  });

  it('hides Reset now when read-only and disables it at 0 credits', () => {
    renderCodex(2, true);
    expect(screen.queryByRole('button', { name: 'Reset now' })).toBeNull();
    cleanup();
    renderCodex(0);
    expect(screen.getByTestId('plan-usage-reset-credits').textContent).toContain('None left on this account');
    expect((screen.getByRole('button', { name: 'Reset now' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
