/**
 * In a pane window, dashboard links (history.pushState + popstate, or a same-origin <a>) must act in the
 * dashboard window. Installs both catches; returns the uninstall function (PAN-6404 D1, D13).
 *
 * A same-origin history write to another path is forwarded and not applied, so the location stays on
 * /popout/pane and the popstate the caller dispatches next re-renders the pane window unchanged. A write
 * that keeps the path (a ?tab= or ?spec= update) applies as usual.
 */
type HistoryWrite = History['pushState']

export function installPathForwarder(forward: (path: string) => void): () => void {
  const originalPush = history.pushState
  const originalReplace = history.replaceState

  const wrap =
    (original: HistoryWrite): HistoryWrite =>
    (data, unused, url) => {
      if (url !== undefined && url !== null) {
        const target = new URL(String(url), location.href)
        if (target.origin === location.origin && target.pathname !== location.pathname) {
          forward(target.pathname + target.search + target.hash)
          return
        }
      }
      original.call(history, data, unused, url)
    }

  const onClick = (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null
    if (!(anchor instanceof HTMLAnchorElement)) return
    const targetAttr = anchor.getAttribute('target')
    if (targetAttr && targetAttr !== '_self') return
    if (anchor.hasAttribute('download')) return
    // MarkdownFileLink: the href is a file on disk, which its own click handler opens (PAN-7869).
    if (anchor.hasAttribute('data-file-link')) return
    // IssueAnchor: its own click opens the issue, or what stands there in its place, such as a menu (PAN-8072).
    if (anchor.hasAttribute('data-issue-link')) return
    const url = new URL(anchor.href)
    if (url.origin !== location.origin || url.pathname.startsWith('/popout/')) return
    event.preventDefault()
    forward(url.pathname + url.search + url.hash)
  }

  history.pushState = wrap(originalPush)
  history.replaceState = wrap(originalReplace)
  document.addEventListener('click', onClick, true)

  return () => {
    history.pushState = originalPush
    history.replaceState = originalReplace
    document.removeEventListener('click', onClick, true)
  }
}
