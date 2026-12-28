import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DELETE_STATEMENT as PHONE_DELETE_STATEMENT } from '../../../../apps/mobile/src/shell/accountDeletionCopy.ts';
import { DELETE_STATEMENT } from '../../../../services/account/src/account-page/page.ts';

describe('phone account-deletion copy parity (PAN-5107)', () => {
  it('DELETE_STATEMENT matches the account page', () => {
    expect(PHONE_DELETE_STATEMENT).toBe(DELETE_STATEMENT);
  });

  it('phone.mdx and the app privacy page hold the statement', () => {
    for (const file of ['configuration/phone.mdx', 'apps/mobile/store/privacy-app.html']) {
      const text = readFileSync(new URL(`../../../../${file}`, import.meta.url), 'utf8').replace(/\s+/g, ' ');
      expect(text, file).toContain(DELETE_STATEMENT);
    }
  });
});
