// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/web/src/components/settings/browserImportWizard.logic.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
//
// PAN-6045 adaptations (PRD §5.14): t3code's step functions (`initialWizardStep`, `outcomeToStep`,
// `canCloseWizard`) become one pure reducer over Overdeck's check-then-run flow. The wait steps
// are `quit`, `keychain` (new: the Keychain, the Linux Secret Service and Windows DPAPI) and `fda`;
// the blocked step keeps the source it explains; a failure that is neither a wait nor a block stays
// on the source step as an inline error. The steps map to the approved step indicator
// Source · Configure · Import · Done. i18n (`gt-react`) is not ported.
import type {
  BrowserCookieImportCheck,
  BrowserCookieImportCheckInput,
  BrowserCookieImportFailureReason,
  BrowserCookieImportRunStatus,
} from '@overdeck/contracts';

export type WaitKind = 'quit' | 'keychain' | 'fda';

/** What a failure shows: the copy the route sent and the reason it maps from. */
export interface WizardFailure {
  readonly reason: string;
  readonly title: string | null;
  readonly message: string;
}

export type WizardStep =
  | { readonly step: 'source' }
  | { readonly step: 'wait'; readonly wait: WaitKind; readonly input: BrowserCookieImportCheckInput; readonly failure: WizardFailure }
  | { readonly step: 'blocked'; readonly reason: BrowserCookieImportFailureReason; readonly browser: string }
  | { readonly step: 'configure'; readonly check: BrowserCookieImportCheck }
  | { readonly step: 'progress'; readonly check: BrowserCookieImportCheck; readonly status: BrowserCookieImportRunStatus }
  | { readonly step: 'done'; readonly status: BrowserCookieImportRunStatus };

export interface WizardState {
  readonly current: WizardStep;
  /** A request is in flight (check or run). */
  readonly pending: boolean;
  /** An inline error under the source list or the configure form. */
  readonly error: string | null;
}

export type WizardEvent =
  | { readonly type: 'checkStarted' }
  | { readonly type: 'checkSucceeded'; readonly check: BrowserCookieImportCheck }
  | { readonly type: 'checkFailed'; readonly input: BrowserCookieImportCheckInput; readonly failure: WizardFailure; readonly browser: string }
  | { readonly type: 'localError'; readonly message: string }
  | { readonly type: 'showBlocked'; readonly reason: BrowserCookieImportFailureReason; readonly browser: string }
  | { readonly type: 'back' }
  | { readonly type: 'runStarted'; readonly status: BrowserCookieImportRunStatus }
  | { readonly type: 'runFailed'; readonly message: string }
  | { readonly type: 'statusChanged'; readonly status: BrowserCookieImportRunStatus };

export const INITIAL_WIZARD_STATE: WizardState = { current: { step: 'source' }, pending: false, error: null };

const KEYCHAIN_REASONS: ReadonlySet<string> = new Set(['needsKeychainApproval', 'keychainItemMissing', 'keychainUnavailable']);
const BLOCKED_REASONS: ReadonlySet<string> = new Set(['appBoundEncryption', 'unsupportedPlatform']);

/** The wait a failure asks for, or null when it is not one a person can fix and retry. */
export function waitForReason(reason: string): WaitKind | null {
  if (reason === 'browserRunning') return 'quit';
  if (KEYCHAIN_REASONS.has(reason)) return 'keychain';
  if (reason === 'needsFullDiskAccess') return 'fda';
  return null;
}

export const isBlockedReason = (reason: string): reason is BrowserCookieImportFailureReason => BLOCKED_REASONS.has(reason);

export function cookieImportWizardReducer(state: WizardState, event: WizardEvent): WizardState {
  switch (event.type) {
    case 'checkStarted':
      return { ...state, pending: true, error: null };
    case 'checkSucceeded':
      return { current: { step: 'configure', check: event.check }, pending: false, error: null };
    case 'checkFailed': {
      const wait = waitForReason(event.failure.reason);
      if (wait !== null) return { current: { step: 'wait', wait, input: event.input, failure: event.failure }, pending: false, error: null };
      if (isBlockedReason(event.failure.reason)) {
        return { current: { step: 'blocked', reason: event.failure.reason, browser: event.browser }, pending: false, error: null };
      }
      return { current: { step: 'source' }, pending: false, error: event.failure.message };
    }
    case 'localError':
      return { ...state, pending: false, error: event.message };
    case 'showBlocked':
      return { current: { step: 'blocked', reason: event.reason, browser: event.browser }, pending: false, error: null };
    case 'back':
      return INITIAL_WIZARD_STATE;
    case 'runStarted':
      if (state.current.step !== 'configure') return state;
      return { current: { step: 'progress', check: state.current.check, status: event.status }, pending: false, error: null };
    case 'runFailed':
      return { ...state, pending: false, error: event.message };
    case 'statusChanged': {
      // The same status again changes nothing, so a re-run effect never re-renders.
      if (state.current.step !== 'progress' || state.current.status === event.status) return state;
      if (event.status.state === 'done') return { current: { step: 'done', status: event.status }, pending: false, error: null };
      if (event.status.state === 'failed') {
        return { current: { step: 'source' }, pending: false, error: event.status.failure?.message ?? 'The import failed.' };
      }
      return { ...state, current: { ...state.current, status: event.status } };
    }
  }
}

/** Index in Source · Configure · Import · Done. */
export function wizardStepIndex(step: WizardStep): number {
  if (step.step === 'configure') return 1;
  if (step.step === 'progress') return 2;
  if (step.step === 'done') return 3;
  return 0;
}

/** The close button, Cancel and Escape are off while the write runs (t3code `canCloseWizard`). */
export const canCloseWizard = (step: WizardStep) => step.step !== 'progress';

export const formatCount = (value: number) => value.toLocaleString('en-US');
