/**
 * Open the Usage page with filters set (PAN-6056), e.g.
 * `navigateToUsage('metric=cost&period=7d&breakdown=project&focus=overdeck')`.
 * Pushes the URL with its query and fires `popstate`, the way Project home
 * navigates, so the app switches tab and the page reads the query.
 */
export function navigateToUsage(params: string): void {
  const query = params.replace(/^\?/, '');
  window.history.pushState({ tab: 'usage' }, '', query ? `/usage?${query}` : '/usage');
  window.dispatchEvent(new PopStateEvent('popstate'));
}
