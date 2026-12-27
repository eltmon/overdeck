/** The view SessionPanel shows for a session, remembered per session across tabs and reloads. */
function getViewKey(sessionId: string): string {
  return `mc-session-panel-view:${sessionId}`;
}

export type PanelView = 'conversation' | 'terminal' | 'findings';

export function readView(sessionId: string): PanelView {
  try {
    const stored = localStorage.getItem(getViewKey(sessionId));
    if (stored === 'terminal' || stored === 'findings') return stored;
    return 'conversation';
  } catch {
    return 'conversation';
  }
}

export function writeView(sessionId: string, view: PanelView): void {
  try {
    localStorage.setItem(getViewKey(sessionId), view);
  } catch { /* ignore */ }
}
