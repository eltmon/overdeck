/** Opens the page Projects (`/projects`, PAN-7684) from anywhere in the app. */
export function navigateToProjects(): void {
  window.history.pushState({ tab: 'projects' }, '', '/projects');
  window.dispatchEvent(new PopStateEvent('popstate'));
}
