/**
 * The one way to the Activity page's Feed, where Needs you lives (PAN-6732). The page remembers the
 * operator's last view, so a link to a decision names the Feed instead of landing on Diagnostics.
 */
const FEED_QUERY = 'view=feed';

export function openActivityFeed(): void {
  if (window.location.pathname !== '/activity' || !urlNamesActivityFeed()) window.history.pushState({}, '', `/activity?${FEED_QUERY}`);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function urlNamesActivityFeed(): boolean {
  return new URLSearchParams(window.location.search).get('view') === 'feed';
}

/** Once the operator picks a view, the stored choice decides again. */
export function forgetActivityFeedUrl(): void {
  if (urlNamesActivityFeed()) window.history.replaceState(window.history.state, '', window.location.pathname);
}
