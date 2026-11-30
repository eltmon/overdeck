/**
 * PAN-5695: the mask format the settings API and the Settings page share.
 */
import { describe, expect, it } from 'vitest';
import { isEditedSecretMask, isSecretMask, maskSecret, nextSecretInput, SECRET_MASK } from '../settings-secrets';

describe('settings secret masks (PAN-5695)', () => {
  it('masks a stored secret, showing the last four characters of a long one', () => {
    expect(maskSecret('sk-proj-0123456789abcdef')).toBe(`${SECRET_MASK}cdef`);
    expect(maskSecret('short-key')).toBe(SECRET_MASK);
    expect(maskSecret('$OPENAI_API_KEY')).toBe('$OPENAI_API_KEY');
    expect(maskSecret('')).toBe('');
    expect(maskSecret(undefined)).toBeUndefined();
  });

  it('tells an unchanged mask from an edited one', () => {
    expect(isSecretMask(`${SECRET_MASK}cdef`)).toBe(true);
    expect(isSecretMask(SECRET_MASK)).toBe(true);
    expect(isSecretMask(`${SECRET_MASK}cdefX`)).toBe(false);
    expect(isSecretMask('sk-real')).toBe(false);
    expect(isEditedSecretMask(`${SECRET_MASK}cdefX`)).toBe(true);
    expect(isEditedSecretMask(`X${SECRET_MASK}`)).toBe(true);
    expect(isEditedSecretMask(`${SECRET_MASK}cdef`)).toBe(false);
    expect(isEditedSecretMask('sk-real')).toBe(false);
  });

  it('replaces the mask on the first edit of a masked field', () => {
    const mask = `${SECRET_MASK}cdef`;
    expect(nextSecretInput(mask, `${mask}s`)).toBe('s');
    expect(nextSecretInput(mask, mask.slice(0, -1))).toBe('');
    expect(nextSecretInput(mask, 'sk-pasted')).toBe('sk-pasted');
    expect(nextSecretInput('sk-typed', 'sk-typed2')).toBe('sk-typed2');
    expect(nextSecretInput(undefined, 'x')).toBe('x');
  });
});
