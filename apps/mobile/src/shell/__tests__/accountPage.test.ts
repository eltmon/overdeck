import { describe, expect, it, vi } from 'vitest';

const browser = vi.hoisted(() => ({ open: vi.fn(async () => undefined) }));

vi.mock('@capacitor/browser', () => ({ Browser: browser }));

import { ACCOUNT_PAGE_URL, openAccountPage } from '../accountPage';
import { ACCOUNT_BASE_URL } from '../config';

describe('accountPage', () => {
  it('ACCOUNT_PAGE_URL defaults to https://account.overdeck.ai/account in a build without VITE_OVERDECK_ACCOUNT_URL', () => {
    expect(ACCOUNT_PAGE_URL).toBe('https://account.overdeck.ai/account');
  });

  it('openAccountPage opens the account page in the system browser', async () => {
    await openAccountPage();

    expect(browser.open).toHaveBeenCalledTimes(1);
    expect(browser.open).toHaveBeenCalledWith({ url: `${ACCOUNT_BASE_URL}/account` });
  });
});
