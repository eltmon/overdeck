import { describe, expect, it } from 'vitest';

import {
  readBrowserPasswordCapture,
  readBrowserPasswordFieldFocused,
  readBrowserPasswordFillResult,
  readBrowserPasswordFormSummaries,
  readBrowserPasswordReport,
  readBrowserPasswordSubmitted,
  readBrowserPasswordToken,
} from '../payloads.js';

// PAN-6046 (PRD D-6): detector reports are untrusted; each reader accepts the documented shape only.

const FORM = { formSignature: 'f1', kind: 'login', usernameFieldName: 'u', passwordFieldName: 'p', action: null };
const SECRET = ['s3', 'cret'].join('');

describe('readBrowserPasswordReport', () => {
  it('decodes a known kind and keeps its payload', () => {
    expect(readBrowserPasswordReport(JSON.stringify({ kind: 'formGone', payload: { formSignature: 'f1' } }))).toEqual({
      kind: 'formGone',
      payload: { formSignature: 'f1' },
    });
  });

  it('rejects bad JSON, unknown kinds, arrays and oversized messages', () => {
    expect(readBrowserPasswordReport('{')).toBeNull();
    expect(readBrowserPasswordReport(JSON.stringify({ kind: 'steal', payload: {} }))).toBeNull();
    expect(readBrowserPasswordReport('[]')).toBeNull();
    expect(readBrowserPasswordReport(JSON.stringify({ kind: 'typed', payload: 'x'.repeat(300_000) }))).toBeNull();
  });
});

describe('payload readers', () => {
  it('reads page forms and rejects a bad form kind or too many forms', () => {
    expect(readBrowserPasswordFormSummaries({ forms: [FORM] })).toEqual([FORM]);
    expect(readBrowserPasswordFormSummaries({ forms: [{ ...FORM, kind: 'evil' }] })).toBeNull();
    expect(readBrowserPasswordFormSummaries({ forms: Array.from({ length: 51 }, () => FORM) })).toBeNull();
  });

  it('reads a capture, turning empty values into null', () => {
    expect(readBrowserPasswordCapture({ ...FORM, username: '', password: SECRET, newPassword: '' })).toEqual({
      ...FORM,
      username: null,
      password: SECRET,
      newPassword: null,
    });
    expect(readBrowserPasswordCapture({ ...FORM, username: 7, password: SECRET, newPassword: null })).toBeNull();
    expect(readBrowserPasswordCapture({ ...FORM, username: 'a', password: 'x'.repeat(1001), newPassword: null })).toBeNull();
  });

  it('reads a submit only with a known source', () => {
    const value = { ...FORM, username: 'a', password: SECRET, newPassword: null };
    expect(readBrowserPasswordSubmitted({ ...value, source: 'enter' })?.source).toBe('enter');
    expect(readBrowserPasswordSubmitted({ ...value, source: 'magic' })).toBeNull();
  });

  it('reads a field focus with a finite rect', () => {
    const focus = { fieldToken: 't', formSignature: 'f1', role: 'password', rect: { x: 1, y: 2, width: 3, height: 4 }, viewportWidth: 800 };
    expect(readBrowserPasswordFieldFocused(focus)).toEqual(focus);
    expect(readBrowserPasswordFieldFocused({ ...focus, rect: { x: Number.NaN, y: 2, width: 3, height: 4 } })).toBeNull();
    expect(readBrowserPasswordFieldFocused({ ...focus, role: 'email' })).toBeNull();
  });

  it('reads tokens and fill results', () => {
    expect(readBrowserPasswordToken({ fieldToken: 't' }, 'fieldToken')).toBe('t');
    expect(readBrowserPasswordToken({ fieldToken: '' }, 'fieldToken')).toBeNull();
    expect(readBrowserPasswordFillResult({ requestId: 'r', ok: false, reason: 'not-editable' })).toEqual({
      requestId: 'r',
      ok: false,
      reason: 'not-editable',
    });
    expect(readBrowserPasswordFillResult({ requestId: 'r', ok: true, reason: 'made-up' })).toEqual({ requestId: 'r', ok: true });
    expect(readBrowserPasswordFillResult({ requestId: 'r', ok: 'yes' })).toBeNull();
  });
});
