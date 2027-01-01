import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installPathForwarder } from '../pathForwarder'

const POPOUT = '/popout/pane?deck=proj&pane=p1'

let uninstall: (() => void) | null = null

function install() {
  const forward = vi.fn<(path: string) => void>()
  uninstall = installPathForwarder(forward)
  return forward
}

function link(href: string, attrs: Record<string, string> = {}): HTMLAnchorElement {
  const a = document.createElement('a')
  a.href = href
  a.textContent = 'link'
  for (const [name, value] of Object.entries(attrs)) a.setAttribute(name, value)
  document.body.appendChild(a)
  return a
}

/** Clicks `el`; returns whether the forwarder prevented the default. Then prevents it so happy-dom never navigates. */
function click(el: Element, init: MouseEventInit = {}): { defaultPrevented: boolean } {
  let prevented = false
  const record = (event: Event) => {
    prevented = event.defaultPrevented
    event.preventDefault()
  }
  window.addEventListener('click', record)
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }))
  window.removeEventListener('click', record)
  return { defaultPrevented: prevented }
}

beforeEach(() => {
  history.replaceState(null, '', POPOUT)
})

afterEach(() => {
  uninstall?.()
  uninstall = null
  document.body.innerHTML = ''
})

describe('installPathForwarder (PAN-6404 D13)', () => {
  it('a pushState to /agents is forwarded and the location stays on /popout/pane', () => {
    const forward = install()
    history.pushState({}, '', '/agents?x=1#h')
    expect(forward).toHaveBeenCalledWith('/agents?x=1#h')
    expect(location.pathname).toBe('/popout/pane')
  })

  it('a popstate listener registered before install sees /popout/pane after a forwarded push', () => {
    const seen: string[] = []
    const listener = () => seen.push(location.pathname)
    window.addEventListener('popstate', listener)
    try {
      const forward = install()
      history.pushState({}, '', '/agents')
      window.dispatchEvent(new PopStateEvent('popstate'))
      expect(forward).toHaveBeenCalledWith('/agents')
      expect(seen).toEqual(['/popout/pane'])
    } finally {
      window.removeEventListener('popstate', listener)
    }
  })

  it('a replaceState that stays on /popout/pane is applied and not forwarded', () => {
    const forward = install()
    history.replaceState(null, '', `${POPOUT}&tab=files`)
    expect(location.search).toContain('tab=files')
    history.pushState(null, '', `${POPOUT}&tab=changes`)
    expect(location.search).toContain('tab=changes')
    history.pushState({ a: 1 }, '')
    expect(history.state).toEqual({ a: 1 })
    expect(forward).not.toHaveBeenCalled()
  })

  it('a click on a same-origin link is forwarded and prevented', () => {
    const forward = install()
    const event = click(link('/board'))
    expect(forward).toHaveBeenCalledWith('/board')
    expect(event.defaultPrevented).toBe(true)
  })

  it('a click inside a link element is forwarded', () => {
    const forward = install()
    const span = document.createElement('span')
    link('/issues/PAN-1?tab=files').appendChild(span)
    click(span)
    expect(forward).toHaveBeenCalledWith('/issues/PAN-1?tab=files')
  })

  it('a link with target=_blank, another origin, a modifier key, a non-primary button, a download, a file link or a /popout/ path is left alone', () => {
    const forward = install()
    const events = [
      click(link('/board', { target: '_blank' })),
      click(link('https://example.com/board')),
      click(link('/board'), { ctrlKey: true }),
      click(link('/board'), { metaKey: true }),
      click(link('/board'), { shiftKey: true }),
      click(link('/board'), { button: 1 }),
      click(link('/files/a.txt', { download: '' })),
      click(link('/home/op/repo/a.md:3', { 'data-file-link': '' })),
      click(link('/issues/PAN-1', { 'data-issue-link': '' })),
      click(link('/popout/pane?deck=proj&pane=p2')),
    ]
    expect(forward).not.toHaveBeenCalled()
    expect(events.map((e) => e.defaultPrevented)).toEqual(events.map(() => false))
  })

  it('uninstall restores pushState and replaceState and removes the click listener', () => {
    const push = history.pushState
    const replace = history.replaceState
    const forward = install()
    expect(history.pushState).not.toBe(push)
    uninstall?.()
    uninstall = null
    expect(history.pushState).toBe(push)
    expect(history.replaceState).toBe(replace)
    click(link('/board'))
    expect(forward).not.toHaveBeenCalled()
  })

  it('installing again after an uninstall wraps the originals, not the previous wrapper', () => {
    const push = history.pushState
    const first = install()
    uninstall?.()
    const second = install()
    history.pushState({}, '', '/agents')
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
    uninstall?.()
    uninstall = null
    expect(history.pushState).toBe(push)
  })
})
