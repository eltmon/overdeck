/**
 * The overdeck.ai account page, opened in the system browser. Settings → Delete account opens it,
 * because the account is deleted only there (PAN-5888, PAN-5892).
 */
import { Browser } from '@capacitor/browser';

import { ACCOUNT_BASE_URL } from './config';

export const ACCOUNT_PAGE_URL = `${ACCOUNT_BASE_URL}/account`;

export function openAccountPage(): Promise<void> {
  return Browser.open({ url: ACCOUNT_PAGE_URL });
}
