import { describe, expect, it } from 'vitest';
import type { BrowserCookieImportCheck, BrowserCookieImportCheckInput } from '@overdeck/contracts';
import { INITIAL_WIZARD_STATE, canCloseWizard, cookieImportWizardReducer, wizardStepIndex } from '../cookieImportWizardLogic';

// PAN-6045 §5.14: the wizard's step reducer.

const input: BrowserCookieImportCheckInput = { kind: 'browser', sourceId: 'chrome', profileDirectory: 'Default' };
const failed = (reason: string) =>
  cookieImportWizardReducer(INITIAL_WIZARD_STATE, { type: 'checkFailed', input, browser: 'Chrome', failure: { reason, title: null, message: `copy for ${reason}` } });

const check: BrowserCookieImportCheck = {
  checkId: 'c-1', sourceLabel: 'Chrome · Default', sourceName: 'Chrome', total: 3, importable: 3, skippedGoogle: 0, skippedInvalid: 0, domains: [], moreDomains: 0,
};

describe('cookieImportWizardReducer', () => {
  it('maps each failure to its step', () => {
    expect(failed('browserRunning').current).toMatchObject({ step: 'wait', wait: 'quit', input });
    for (const reason of ['needsKeychainApproval', 'keychainItemMissing', 'keychainUnavailable']) {
      expect(failed(reason).current, reason).toMatchObject({ step: 'wait', wait: 'keychain' });
    }
    expect(failed('needsFullDiskAccess').current).toMatchObject({ step: 'wait', wait: 'fda' });
    expect(failed('appBoundEncryption').current).toEqual({ step: 'blocked', reason: 'appBoundEncryption', browser: 'Chrome' });
    expect(failed('readFailed')).toEqual({ current: { step: 'source' }, pending: false, error: 'copy for readFailed' });
  });

  it('walks a check through configure, progress and done, and locks closing while it runs', () => {
    let state = cookieImportWizardReducer(INITIAL_WIZARD_STATE, { type: 'checkSucceeded', check });
    expect(wizardStepIndex(state.current)).toBe(1);
    const running = { checkId: 'c-1', state: 'running' as const, total: 3, written: 0, currentDomain: null, result: null, failure: null };
    state = cookieImportWizardReducer(state, { type: 'runStarted', status: running });
    expect(state.current.step).toBe('progress');
    expect(canCloseWizard(state.current)).toBe(false);
    const result = { profileId: 'default', profileName: 'Default', imported: 3, skipped: 0, skippedGoogle: 0, skippedInvalid: 0, skippedDomains: [] };
    state = cookieImportWizardReducer(state, { type: 'statusChanged', status: { ...running, state: 'done', written: 3, result } });
    expect(state.current.step).toBe('done');
    expect(wizardStepIndex(state.current)).toBe(3);
    expect(canCloseWizard(state.current)).toBe(true);
  });

  it('returns to the source step with the message when the run fails', () => {
    let state = cookieImportWizardReducer(INITIAL_WIZARD_STATE, { type: 'checkSucceeded', check });
    const running = { checkId: 'c-1', state: 'running' as const, total: 3, written: 0, currentDomain: null, result: null, failure: null };
    state = cookieImportWizardReducer(state, { type: 'runStarted', status: running });
    state = cookieImportWizardReducer(state, {
      type: 'statusChanged',
      status: { ...running, state: 'failed', failure: { reason: 'sessionUnavailable', message: 'The browser engine could not open the profile.' } },
    });
    expect(state).toEqual({ current: { step: 'source' }, pending: false, error: 'The browser engine could not open the profile.' });
  });
});
