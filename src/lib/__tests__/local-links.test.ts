import { describe, expect, it } from 'vitest';

import { hasLocalLink, publicAddress } from '../local-links.js';

/** The hook program bundles the same pattern; tests/scripts/hooks/ask-user-question.test.ts proves its refusal. */
const TEXTS: ReadonlyArray<readonly [string, boolean]> = [
  ['http://localhost:3000', true],
  ['Open http://localhost now', true],
  ['HTTPS://LOCALHOST/x', true],
  ['localhost:3011/m/browser?tab=x', true],
  ['See localhost:3011/ please', true],
  ['[a](http://127.0.0.1/)', true],
  ['http://127.0.1.1:80', true],
  ['http://0.0.0.0:8080/x', true],
  ['http://[::1]:3000/', true],
  ['[::1]:3000/', true],
  ['Ends in a sentence: http://localhost.', true],
  ['first line\nhttp://localhost:3000', true],
  ['見てhttp://localhost:3000/', true],
  ['https://overdeck.localhost/m/browser?tab=x', true],
  ['https://box.tail1.ts.net/m/browser', true],
  ['Postgres listens on localhost:5432', false],
  ['localhost', false],
  ['https://a.com/o?redirect_uri=http://localhost:80/cb', false],
  ['https://a.com/o?redirect_uri=http%3A%2F%2Flocalhost%3A80%2Fcb', false],
  ['https://x.overdeck.localhost/', false],
  ['https://feature-pan-7838.overdeck.localhost/settings', false],
  ['http://localhost.example.com/', false],
  ['http://localhost-app.example.com/', false],
  ['https://a.com/m/browsers', false],
  ['https://api.slack.com/apps', false],
  ['Which strategy?', false],
];

describe('local links', () => {
  it.each(TEXTS)('%j is a local link: %s', (text, local) => {
    expect(hasLocalLink(text)).toBe(local);
  });
});

describe('publicAddress', () => {
  it('keeps the query and the hash', () => {
    const url = 'https://api.slack.com/apps?new_app=1&state=a%20b#keys';
    expect(publicAddress(` ${url} `)).toEqual({ ok: true, url });
  });

  it.each([
    undefined, 7, '', 'api.slack.com/apps', 'ftp://a.com/', 'javascript:alert(1)', 'https://user@a.com/', 'https://user:pw@a.com/',
    'http://localhost:3000/', 'http://localhost./', 'http://127.0.0.1/', 'http://0.0.0.0/', 'http://[::1]/', 'https://feature-x.overdeck.localhost/',
    `https://a.com/${'x'.repeat(2048)}`,
  ])('refuses %j', (value) => {
    expect(publicAddress(value).ok).toBe(false);
  });
});
