// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser-passwords/browser-password-guest-payloads.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046 (PRD D-2, D-6): the guest payload readers, unchanged apart from imports; the detector's
// reports arrive through the `overdeck-passwords` world binding instead of Electron IPC, as JSON
// `{ kind, payload }`, which `readBrowserPasswordReport` (new) decodes first.
import { BROWSER_PASSWORD_PAGE_REPORT_KINDS, type BrowserPasswordPageReportKind } from '@overdeck/contracts';
import type {
  BrowserPasswordFillResult,
  BrowserPasswordFormKind,
  BrowserPasswordFormSummary,
  BrowserPasswordGuestCapture,
  BrowserPasswordGuestFieldFocused,
  BrowserPasswordGuestSubmitted,
  BrowserPasswordRect as BrowserPasswordGuestRect,
} from '@overdeck/contracts';

// Why every report is re-checked here: the detector runs in a page process that page code may have
// compromised, so the host treats its reports as untrusted input.

const FORM_KINDS: readonly string[] = [
  'login',
  'signup',
  'change',
  'username-only',
] satisfies BrowserPasswordFormKind[];
const MAX_SHORT_TEXT = 2048;
const MAX_SECRET_TEXT = 1000;
const MAX_FORMS = 50;

type Payload = Record<string, unknown>;

function isRecord(value: unknown): value is Payload {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function isOptionalText(value: unknown, max: number): value is string | null {
  return value === null || (typeof value === 'string' && value.length <= max);
}

function isFormKind(value: unknown): value is BrowserPasswordFormKind {
  return typeof value === 'string' && FORM_KINDS.includes(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function readRect(value: unknown): BrowserPasswordGuestRect | null {
  if (!isRecord(value)) {
    return null;
  }
  const { x, y, width, height } = value;
  return isFiniteNumber(x) && isFiniteNumber(y) && isFiniteNumber(width) && isFiniteNumber(height)
    ? { x, y, width, height }
    : null;
}

export function readBrowserPasswordFormSummary(value: unknown): BrowserPasswordFormSummary | null {
  if (!isRecord(value)) {
    return null;
  }
  const { formSignature, kind, usernameFieldName, passwordFieldName, action } = value;
  if (
    !isText(formSignature, MAX_SHORT_TEXT) ||
    !isFormKind(kind) ||
    !isOptionalText(usernameFieldName, MAX_SHORT_TEXT) ||
    !isOptionalText(passwordFieldName, MAX_SHORT_TEXT) ||
    !isOptionalText(action, MAX_SHORT_TEXT)
  ) {
    return null;
  }
  return {
    formSignature,
    kind,
    usernameFieldName,
    passwordFieldName,
    action,
  };
}

export function readBrowserPasswordFormSummaries(value: unknown): BrowserPasswordFormSummary[] | null {
  if (!isRecord(value) || !Array.isArray(value.forms) || value.forms.length > MAX_FORMS) {
    return null;
  }
  const forms = value.forms.map(readBrowserPasswordFormSummary);
  return forms.every((form) => form !== null) ? forms : null;
}

export function readBrowserPasswordCapture(value: unknown): BrowserPasswordGuestCapture | null {
  const summary = readBrowserPasswordFormSummary(value);
  if (!summary || !isRecord(value)) {
    return null;
  }
  const { username, password, newPassword } = value;
  if (
    !isOptionalText(username, MAX_SECRET_TEXT) ||
    !isOptionalText(password, MAX_SECRET_TEXT) ||
    !isOptionalText(newPassword, MAX_SECRET_TEXT)
  ) {
    return null;
  }
  return {
    ...summary,
    username: username || null,
    password: password || null,
    newPassword: newPassword || null,
  };
}

export function readBrowserPasswordSubmitted(value: unknown): BrowserPasswordGuestSubmitted | null {
  const capture = readBrowserPasswordCapture(value);
  if (!capture || !isRecord(value)) {
    return null;
  }
  const { source } = value;
  return source === 'submit' || source === 'enter' || source === 'button' ? { ...capture, source } : null;
}

export function readBrowserPasswordFieldFocused(value: unknown): BrowserPasswordGuestFieldFocused | null {
  if (!isRecord(value)) {
    return null;
  }
  const { fieldToken, formSignature, role, viewportWidth } = value;
  const rect = readRect(value.rect);
  if (
    !isText(fieldToken, MAX_SHORT_TEXT) ||
    !isText(formSignature, MAX_SHORT_TEXT) ||
    (role !== 'username' && role !== 'password' && role !== 'new-password') ||
    !isFiniteNumber(viewportWidth) ||
    !rect
  ) {
    return null;
  }
  return { fieldToken, formSignature, role, rect, viewportWidth };
}

export function readBrowserPasswordToken(value: unknown, key: string): string | null {
  if (!isRecord(value)) {
    return null;
  }
  const token = value[key];
  return isText(token, MAX_SHORT_TEXT) ? token : null;
}

export function readBrowserPasswordFillResult(value: unknown): BrowserPasswordFillResult | null {
  if (!isRecord(value)) {
    return null;
  }
  const { requestId, ok, reason } = value;
  if (!isText(requestId, MAX_SHORT_TEXT) || typeof ok !== 'boolean') {
    return null;
  }
  return reason === 'field-gone' ||
    reason === 'not-visible' ||
    reason === 'not-editable' ||
    reason === 'username-mismatch'
    ? { requestId, ok, reason }
    : { requestId, ok };
}

/** The longest binding message the host parses; a form report is far smaller. */
const MAX_REPORT_BYTES = 256 * 1024;

/** PAN-6046: one binding message, `{ kind, payload }`; null when it is not JSON or names no known kind. */
export function readBrowserPasswordReport(
  raw: string,
): { kind: BrowserPasswordPageReportKind; payload: unknown } | null {
  if (raw.length > MAX_REPORT_BYTES) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const kind = parsed.kind;
  return typeof kind === 'string' && (BROWSER_PASSWORD_PAGE_REPORT_KINDS as readonly string[]).includes(kind)
    ? { kind: kind as BrowserPasswordPageReportKind, payload: parsed.payload }
    : null;
}
