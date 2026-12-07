// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/preload/browser/passwords/browser-password-guest-channels.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
// upstream: src/preload/browser/passwords/browser-password-guest-port.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046 (PRD D-6): the report kinds are Overdeck's binding `kind` values (Orca's channel names
// without the `browserPasswords:guest:` prefix), pinned to the contract's list. The host's calls
// into the world replace Orca's to-guest channels, so those are not ported.
import type { BrowserPasswordPageReportKind } from '@overdeck/contracts';

export const PRELOAD_BROWSER_PASSWORDS_GUEST_CHANNELS = {
  pageForms: 'pageForms',
  typed: 'typed',
  submitted: 'submitted',
  formGone: 'formGone',
  fieldFocused: 'fieldFocused',
  fieldBlurred: 'fieldBlurred',
  fillResult: 'fillResult',
} as const satisfies Record<string, BrowserPasswordPageReportKind>;

/** The detector's only way out of the page: the host binding, adapted so tests can stand in for it. */
export type BrowserPasswordGuestPort = {
  send: (channel: BrowserPasswordPageReportKind, payload: unknown) => void;
};
