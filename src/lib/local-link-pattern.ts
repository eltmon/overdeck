/**
 * PAN-7838: a text for a person holds no link that works only on one machine. The person reads it
 * in their own browser, maybe on a phone, so a link to localhost, or to Overdeck's own tab view
 * (`/m/browser`), leads them nowhere or to a browser where they are not signed in.
 *
 * A leaf: `sync-sources/hooks/events/pre-tool-use.ts` bundles this file, so it imports nothing.
 *
 * `sync-sources/hooks/ask-user-question-hook` holds a copy of the pattern and of the refusal for
 * AskUserQuestion. `__tests__/local-links.test.ts` runs one table through both.
 */
const HOST = String.raw`(?:localhost|127(?:\.[0-9]{1,3}){3}|0\.0\.0\.0|\[::1\])`;
/**
 * No look-behind, because jq refuses one: the leading group keeps an address inside another
 * address (`?redirect_uri=http://localhost/`) out. The classes are spelled out, because `\w` and
 * `\d` cover all of Unicode in jq and only ASCII here.
 */
const LOCAL_LINK = new RegExp(
  String.raw`(?:^|[^A-Za-z0-9_=&%/.@-])(?:https?://${HOST}(?!\.?[A-Za-z0-9_-])|${HOST}:[0-9]{1,5}/|https?://[^\s/]+/m/browser(?![A-Za-z0-9_-]))`,
  'i',
);

/** True when `text` holds a link to this machine or to Overdeck's tab view. `localhost:5432` is no link. */
export function hasLocalLink(text: string): boolean {
  return LOCAL_LINK.test(text);
}

export function localLinkRefusal(field: string): string {
  return `${field} has a link to localhost. Give the public address of the page as url to request_sign_in or request_secret; it opens in the person's own browser. For a page you test, name the tab in words.`;
}
