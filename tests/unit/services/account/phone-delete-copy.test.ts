import { describe, expect, it } from 'vitest';
import { DELETE_STATEMENT as PHONE_DELETE_STATEMENT } from '../../../../apps/mobile/src/shell/accountDeletionCopy.ts';
import { DELETE_STATEMENT } from '../../../../services/account/src/account-page/page.ts';

describe('phone account-deletion copy parity (PAN-5107)', () => {
  it('DELETE_STATEMENT matches the account page', () => {
    expect(PHONE_DELETE_STATEMENT).toBe(DELETE_STATEMENT);
  });
});
