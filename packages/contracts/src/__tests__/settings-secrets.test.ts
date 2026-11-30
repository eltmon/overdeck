/**
 * PAN-5695: the mask format the settings API and the Settings page share.
 */
import { describe, expect, it } from 'vitest';
import { isEditedSecretMask, isEnvReference, isSecretMask, maskSecret, maskSettingsSecrets, nextSecretInput, restoreMaskedSecrets, SECRET_MASK, unknownTrackerKeyErrors } from '../settings-secrets';

describe('settings secret masks (PAN-5695)', () => {
  it('masks a stored secret, showing the last four characters of a long one', () => {
    expect(maskSecret('sk-proj-0123456789abcdef')).toBe(`${SECRET_MASK}cdef`);
    expect(maskSecret('short-key')).toBe(SECRET_MASK);
    expect(maskSecret('$OPENAI_API_KEY')).toBe('$OPENAI_API_KEY');
    expect(maskSecret('${OPENAI_API_KEY}')).toBe('${OPENAI_API_KEY}');
    // Only a whole reference is shown as written; a secret that starts with '$' is masked.
    expect(maskSecret('$ecret-with-a-dollar-0123456789')).toBe(`${SECRET_MASK}6789`);
    expect(maskSecret('$OPENAI_API_KEY-and-more')).toBe(`${SECRET_MASK}more`);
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

  it('restores a mask only from an own stored property', () => {
    const restored = restoreMaskedSecrets({ api_keys: { constructor: SECRET_MASK, openai: SECRET_MASK } }, { apiKeys: { openai: 'sk-stored' } });
    expect(restored.api_keys).toEqual({ openai: 'sk-stored' });
  });

  it('names unknown tracker keys', () => {
    expect(unknownTrackerKeyErrors({ tracker_keys: { github: 'x', jira_email: 'y', shortcut: 'z' } })).toEqual(['Unknown tracker key: tracker_keys.shortcut']);
  });

  it('PAN-5738: shows and keeps a $VAR reference for a secret the save did not change', () => {
    const resolved = 'sk-resolved-from-env-0123456789';
    const references = { apiKeys: { openai: '$OPENAI_KEY' }, trackerKeys: { github: '${GH_TOKEN}' } };
    const shown = maskSettingsSecrets({ api_keys: { openai: resolved, google: 'sk-google-plain-0123456789' }, tracker_keys: { github: 'ghp-resolved-0123456789' } }, references);
    expect(shown.api_keys).toEqual({ openai: '$OPENAI_KEY', google: `${SECRET_MASK}6789` });
    expect(shown.tracker_keys).toEqual({ github: '${GH_TOKEN}' });
    const stored = { apiKeys: { openai: resolved } };
    expect(restoreMaskedSecrets({ api_keys: { openai: resolved } }, stored, references).api_keys).toEqual({ openai: '$OPENAI_KEY' });
    expect(restoreMaskedSecrets({ api_keys: { openai: `${SECRET_MASK}6789` } }, stored, references).api_keys).toEqual({ openai: '$OPENAI_KEY' });
    expect(restoreMaskedSecrets({ api_keys: { openai: 'sk-new-typed' } }, stored, references).api_keys).toEqual({ openai: 'sk-new-typed' });
    expect(isEnvReference('$A_B')).toBe(true);
    expect(isEnvReference('$A-B')).toBe(false);
    // resolveEnvVar resolves uppercase names only, so a lowercase '$' value is a literal secret.
    expect(isEnvReference('$myLiteralSecretValue123')).toBe(false);
    expect(maskSecret('$myLiteralSecretValue123')).toBe(`${SECRET_MASK}e123`);
  });
});
