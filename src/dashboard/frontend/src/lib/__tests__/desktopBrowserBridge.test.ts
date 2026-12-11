import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isNativeBrowserHost } from '../desktopBrowserBridge'

function installBridge() {
  window.overdeckBridge = { isDesktopApp: () => true, browser: {} } as unknown as typeof window.overdeckBridge
}

beforeEach(() => {
  window.history.pushState({}, '', '/command-deck')
})

afterEach(() => {
  delete window.overdeckBridge
  window.history.pushState({}, '', '/')
})

describe('isNativeBrowserHost (PAN-6404 D6)', () => {
  it('with the bridge present, the dashboard route is a native host', () => {
    installBridge()
    expect(isNativeBrowserHost()).toBe(true)
  })

  it('with the bridge present, /popout/pane is not', () => {
    installBridge()
    window.history.pushState({}, '', '/popout/pane?deck=proj&pane=p1')
    expect(isNativeBrowserHost()).toBe(false)
  })

  it('with no bridge, neither is', () => {
    expect(isNativeBrowserHost()).toBe(false)
    window.history.pushState({}, '', '/popout/pane?deck=proj&pane=p1')
    expect(isNativeBrowserHost()).toBe(false)
  })
})
