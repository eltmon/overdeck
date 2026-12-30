import { describe, expect, it } from 'vitest';
import { refusal } from '../../../../../src/lib/vault/store/refusals.js';
import { VaultOfflineError, VaultRefusedError } from '../../../../../src/lib/vault/store/types.js';

const GIB = 1024 ** 3;

describe('refusal', () => {
  it('says what happened, that nothing is lost, and what to do', () => {
    expect(refusal({ code: 'quota', usedBytes: 1.5 * GIB, capBytes: GIB }).message).toBe(
      'Your vault on overdeck.ai is full (1.50 GB of 1.00 GB). Nothing was deleted, and new conversations stay only on this computer. For more space see https://account.overdeck.ai/account, or move the vault with pan vault migrate.',
    );
    expect(refusal({ code: 'machine-limit', max: 2 }).message).toBe(
      '2 computers already save to this vault. This one can still read it. Remove a computer at https://account.overdeck.ai/account, then run pan vault sync.',
    );
    expect(refusal({ code: 'signed-out' }).message).toBe('This computer is not signed in to overdeck.ai. Run: pan account login');
    expect(refusal({ code: 'access-ended' }).message).toBe('Your access to overdeck.ai has ended. See: pan account status');
    expect(refusal({ code: 'vault-gone' }).message).toBe("The vault on overdeck.ai is empty now. To start again with this computer's key, run: pan vault setup overdeck://vault");
    expect(refusal({ code: 'ref-limit' }).message).toBe(
      'This vault holds too many conversations for its plan. Nothing was deleted, and new conversations stay only on this computer.',
    );
  });

  it.each([
    [90, '2 minutes'],
    [60, '1 minute'],
    [3 * 3600, '3 hours'],
    [2.2 * 86_400, '3 days'],
  ])('a used-up request budget names the wait of %d s as %s', (retryAfterS, wait) => {
    expect(refusal({ code: 'request-limit', retryAfterS }).message).toBe(
      `This vault has used up its requests on overdeck.ai for now. Nothing was deleted, and saving goes on by itself after ${wait}.`,
    );
  });

  it('is not an offline error, which would be tried again without a word', () => {
    const error = refusal({ code: 'object-too-large', maxBytes: 90 * 2 ** 20 });
    expect(error).toBeInstanceOf(VaultRefusedError);
    expect(error).not.toBeInstanceOf(VaultOfflineError);
    expect(error.code).toBe('object-too-large');
  });
});
