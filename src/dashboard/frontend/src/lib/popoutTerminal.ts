/** Opens a terminal session in its own window. A leaf module, so a chat notice can use it without the terminal panel (PAN-8132). */
export function popoutTerminal(sessionName: string, title: string): void {
  const bridge = window.overdeckBridge;
  if (bridge?.isDesktopApp?.()) {
    bridge.openTerminalWindow(sessionName, title);
    return;
  }

  const popupName = `terminal-${sessionName}`;
  const features = 'width=900,height=650,menubar=no,toolbar=no,location=no,status=no,resizable=yes,scrollbars=no';
  window.open(`/terminal/${sessionName}?title=${encodeURIComponent(title)}`, popupName, features);
}
