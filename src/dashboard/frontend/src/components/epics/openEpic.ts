/** The routed page of one epic, `/epics/<key>` (PAN-7139). Any ticket key is an epic here. */
export const epicPath = (key: string) => `/epics/${encodeURIComponent(key.trim().toUpperCase())}`;

export function navigateToEpic(key: string): void {
  window.history.pushState({ tab: 'epic' }, '', epicPath(key));
  window.dispatchEvent(new PopStateEvent('popstate'));
}
