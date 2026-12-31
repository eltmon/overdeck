/**
 * PAN-8234 — while the whole issue scrolls, the body of the Conversation tab is as high as the room that the shell has for it,
 * without the row of tabs and the message box, while a question card is open above. The card stands outside the window
 * then, and the transcript gets the room. `--tab-room` on the body says how high that is; the classes of `IssueDetail`
 * use it only with `whole-scroll:`.
 */
export function followTabRoom(body: HTMLElement): () => void {
  const shell = body.closest<HTMLElement>('[data-issue-scroller]');
  const row = shell?.querySelector<HTMLElement>('[data-section="DrawerTabs"]');
  if (!shell || !row) return () => {};
  const dock = shell.querySelector<HTMLElement>('[data-message-dock]');
  const set = () => body.style.setProperty('--tab-room', `${shell.clientHeight - row.offsetHeight - (dock?.offsetHeight ?? 0)}px`);
  set();
  // Never the body: its height is what changes here.
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(set);
  for (const part of [shell, row, dock]) if (part) observer?.observe(part);
  return () => {
    observer?.disconnect();
    body.style.removeProperty('--tab-room');
  };
}
