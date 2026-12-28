/** Opens the Home of a project (`/command-deck/<key>`) from anywhere in the app. */
export function navigateToProject(key: string): void {
  window.history.pushState({ tab: 'command-deck' }, '', `/command-deck/${encodeURIComponent(key)}`);
  window.dispatchEvent(new PopStateEvent('popstate'));
}
