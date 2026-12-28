/** PAN-7797 D-5: when a sign-in counts as over. */
import { describe, expect, it } from 'vitest';

import { isSignedIn, looksLikeSignIn, type SignInPage } from '../sign-in/finish.js';

const page = (url: string, extra: Partial<SignInPage> = {}): SignInPage => ({ url, loading: false, hasSignInField: false, popupOpen: false, ...extra });
const facts = (startOrigin: string | null, doneUrl: string | null = null) => ({ tabId: 't', startOrigin, doneUrl });

describe('looksLikeSignIn', () => {
  it.each([
    'https://auth.example.com/', 'https://login.example.com/x', 'https://example.com/sign-in', 'https://example.com/users/sign_in',
    'https://example.com/two-factor', 'https://github.com/sessions/two-factor/app', 'https://github.com/session', 'https://example.com/check-your-email',
    'https://example.com/account/verify', 'https://example.com/Verification', 'https://example.com/oauth2/start', 'https://example.com/login.php',
    'https://example.com/confirm-email', 'https://example.com/magic', 'https://example.com/2fa',
  ])('%s', (url) => expect(looksLikeSignIn(url)).toBe(true));

  it.each([
    'https://example.com/', 'https://example.com/authors', 'https://example.com/apps?next=/login', 'https://example.com/a#/login',
    'https://blog.example.com/passwords-explained', 'https://example.com/magical', 'not an address',
  ])('not %s', (url) => expect(looksLikeSignIn(url)).toBe(false));
});

describe('isSignedIn', () => {
  const slack = facts('https://slack.com');
  it.each<[string, Parameters<typeof isSignedIn>, boolean]>([
    ['the password page', [slack, true, page('https://slack.com/workspace', { hasSignInField: true })], false],
    ['a code page with a field', [slack, true, page('https://slack.com/z', { hasSignInField: true })], false],
    ['"check your mail" without a field', [slack, true, page('https://slack.com/check-your-email')], false],
    ['a second page of the sign-in', [slack, true, page('https://slack.com/confirm/device')], false],
    ['while the page loads', [slack, true, page('https://app.slack.com/client', { loading: true })], false],
    ['while a popup is open', [slack, true, page('https://app.slack.com/client', { popupOpen: true })], false],
    ['back on the same site', [slack, true, page('https://app.slack.com/client')], true],
    ['on another site', [slack, true, page('https://accounts.example.com/client')], false],
    ['another user of a shared domain', [facts('https://alice.github.io'), true, page('https://bob.github.io/')], false],
    ['a page that never was a sign-in', [slack, false, page('https://slack.com/pricing')], false],
    ['an empty tab', [slack, true, page('about:blank')], false],
    ['without a start address', [facts(null), true, page('https://slack.com/client')], false],
    ['Atlassian without doneUrl', [facts('https://id.atlassian.com'), true, page('https://acme.atlassian.net/jira')], false],
    ['Atlassian with doneUrl', [facts('https://id.atlassian.com', 'https://acme.atlassian.net/jira'), true, page('https://acme.atlassian.net/jira/projects?x=1')], true],
    ['doneUrl, though the start was no sign-in', [facts('https://atlassian.com', 'https://acme.atlassian.net/'), false, page('https://acme.atlassian.net/jira')], true],
    ['doneUrl, on another host', [facts('https://id.atlassian.com', 'https://acme.atlassian.net/jira'), true, page('https://id.atlassian.com/jira')], false],
    ['doneUrl, on a path that only starts alike', [facts('https://x.com', 'https://x.com/app'), true, page('https://x.com/apple')], false],
    ['doneUrl, with a field still there', [facts('https://x.com', 'https://x.com/app'), true, page('https://x.com/app', { hasSignInField: true })], false],
  ])('%s', (_name, args, expected) => expect(isSignedIn(...args)).toBe(expected));
});
