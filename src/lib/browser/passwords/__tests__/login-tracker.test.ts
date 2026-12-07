import type { BrowserPasswordFormSummary, BrowserPasswordGuestCapture } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BrowserPasswordLoginTracker, type BrowserPasswordSucceededLogin } from '../login-tracker.js';

// PAN-6046 (PRD WI-9, §5.5): Orca's login tracker. Delays run on fake timers (repo rule).

const ORIGIN = 'https://a.test';
const FORM: BrowserPasswordFormSummary = {
  formSignature: 'form-1',
  kind: 'login',
  usernameFieldName: 'user',
  passwordFieldName: 'pass',
  action: 'https://a.test/session',
};
// Secret-looking values are built at runtime (project memory github-push-protection-fake-tokens).
const SECRET = ['hunter', String(2)].join('');
const capture = (overrides: Partial<BrowserPasswordGuestCapture> = {}): BrowserPasswordGuestCapture => ({
  ...FORM,
  username: 'ada',
  password: SECRET,
  newPassword: null,
  ...overrides,
});

function tracker() {
  const succeeded: BrowserPasswordSucceededLogin[] = [];
  const instance = new BrowserPasswordLoginTracker({
    onLoginSucceeded: (login) => succeeded.push(login),
    schedule: (delayMs, run) => {
      const timer = setTimeout(run, delayMs);
      return () => clearTimeout(timer);
    },
    now: () => Date.now(),
  });
  return { instance, succeeded };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('BrowserPasswordLoginTracker', () => {
  it('succeeds once when the submitted form goes away', () => {
    const { instance, succeeded } = tracker();
    instance.submitted(ORIGIN, capture());
    instance.formGone('form-1');
    instance.formGone('form-1');
    expect(succeeded).toEqual([{ origin: ORIGIN, capture: capture(), username: 'ada' }]);
  });

  it('ignores formGone for another form', () => {
    const { instance, succeeded } = tracker();
    instance.submitted(ORIGIN, capture());
    instance.formGone('form-2');
    expect(succeeded).toEqual([]);
  });

  it('fails when the next document shows the same form again', async () => {
    const { instance, succeeded } = tracker();
    instance.submitted(ORIGIN, capture());
    instance.navigationStarted(true);
    instance.navigated(200);
    instance.documentReady();
    expect(instance.wantsPageForms()).toBe(true);
    instance.pageForms([FORM]);
    await vi.advanceTimersByTimeAsync(2500);
    expect(succeeded).toEqual([]);
  });

  it('succeeds 2.5 s after the next document settles without the form', async () => {
    const { instance, succeeded } = tracker();
    instance.submitted(ORIGIN, capture());
    instance.navigationStarted(true);
    instance.documentReady();
    instance.pageForms([{ ...FORM, formSignature: 'other', action: null, passwordFieldName: null }]);
    await vi.advanceTimersByTimeAsync(2499);
    expect(succeeded).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(succeeded).toHaveLength(1);
  });

  it('fails on an HTTP error or a failed navigation', async () => {
    const first = tracker();
    first.instance.submitted(ORIGIN, capture());
    first.instance.navigationStarted(true);
    first.instance.navigated(401);
    first.instance.documentReady();
    await vi.advanceTimersByTimeAsync(5000);
    expect(first.succeeded).toEqual([]);

    const second = tracker();
    second.instance.submitted(ORIGIN, capture());
    second.instance.navigationStarted(true);
    second.instance.navigationFailed();
    second.instance.documentReady();
    await vi.advanceTimersByTimeAsync(5000);
    expect(second.succeeded).toEqual([]);
  });

  it('drops the attempt after 6 s on the same document', async () => {
    const { instance, succeeded } = tracker();
    instance.submitted(ORIGIN, capture());
    await vi.advanceTimersByTimeAsync(6000);
    instance.formGone('form-1');
    expect(succeeded).toEqual([]);
  });

  it('counts a renderer navigation after typing as a submit', async () => {
    const { instance, succeeded } = tracker();
    instance.typed(ORIGIN, capture());
    instance.navigationStarted(true);
    instance.documentReady();
    await vi.advanceTimersByTimeAsync(2500);
    expect(succeeded).toHaveLength(1);
  });

  it('does not count a browser-initiated navigation after typing', async () => {
    const { instance, succeeded } = tracker();
    instance.typed(ORIGIN, capture());
    instance.navigationStarted(false);
    instance.documentReady();
    await vi.advanceTimersByTimeAsync(2500);
    expect(succeeded).toEqual([]);
  });

  it('carries the username from a username-only step of the same site', () => {
    const { instance, succeeded } = tracker();
    instance.submitted('https://id.a.test', capture({ kind: 'username-only', password: null, formSignature: 'step-1' }));
    instance.submitted(ORIGIN, capture({ username: null }));
    instance.formGone('form-1');
    expect(succeeded[0]?.username).toBe('ada');
  });

  it('forgets a username-only step after 5 minutes', async () => {
    const { instance, succeeded } = tracker();
    instance.submitted(ORIGIN, capture({ kind: 'username-only', password: null, formSignature: 'step-1' }));
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1);
    instance.submitted(ORIGIN, capture({ username: null }));
    instance.formGone('form-1');
    expect(succeeded[0]?.username).toBeNull();
  });
});
