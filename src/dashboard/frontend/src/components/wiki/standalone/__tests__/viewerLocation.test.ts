import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  conceptAddressUrl,
  getViewerLocation,
  navigateViewer,
  parseViewerUrl,
  resetViewerLocationForTests,
  stepViewer,
  subscribeViewerLocation,
  viewerUrlFor,
} from '../viewerLocation'

beforeEach(() => {
  resetViewerLocationForTests()
  history.replaceState(null, '', '/')
})

describe('viewerLocation', () => {
  it('parseViewerUrl reads a page and a fragment and decodes them', () => {
    expect(parseViewerUrl('/p/wiki/a%20b.md', '#my-heading')).toEqual({ path: 'wiki/a b.md', fragment: 'my-heading' })
  })

  it('parseViewerUrl treats / as the home page', () => {
    expect(parseViewerUrl('/', '')).toEqual({ path: '', fragment: undefined })
    expect(parseViewerUrl('/assets/x.js', '')).toEqual({ path: '', fragment: undefined })
  })

  it('viewerUrlFor is the inverse', () => {
    expect(viewerUrlFor('')).toBe('/')
    const url = viewerUrlFor('wiki/a b#c.md', 'my heading')
    expect(url).toBe('/p/wiki/a%20b%23c.md#my%20heading')
    const hashAt = url.indexOf('#', url.lastIndexOf('/'))
    expect(parseViewerUrl(url.slice(0, hashAt), url.slice(hashAt))).toEqual({ path: 'wiki/a b#c.md', fragment: 'my heading' })
  })

  it('navigateViewer pushes an entry and enables Back', () => {
    const listener = vi.fn()
    subscribeViewerLocation(listener)
    expect(getViewerLocation().canBack).toBe(false)
    navigateViewer('wiki/a.md', 'usage')
    expect(window.location.pathname).toBe('/p/wiki/a.md')
    expect(window.location.hash).toBe('#usage')
    expect(history.state).toEqual({ idx: 1, max: 1 })
    expect(getViewerLocation()).toMatchObject({ path: 'wiki/a.md', fragment: 'usage', canBack: true, canForward: false })
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('navigating to the current page only raises the nonce', () => {
    navigateViewer('wiki/a.md')
    const before = getViewerLocation()
    const length = history.length
    navigateViewer('wiki/a.md')
    const after = getViewerLocation()
    expect(history.length).toBe(length)
    expect(history.state).toEqual({ idx: 1, max: 1 })
    expect(after.nonce).toBe(before.nonce + 1)
    expect(after.path).toBe('wiki/a.md')
  })

  it('popstate updates the path and enables Forward', () => {
    navigateViewer('a.md')
    navigateViewer('b.md')
    history.replaceState({ idx: 1 }, '', '/p/a.md')
    window.dispatchEvent(new PopStateEvent('popstate', { state: { idx: 1 } }))
    expect(getViewerLocation()).toMatchObject({ path: 'a.md', canBack: true, canForward: true })
  })

  it('a reload after Back keeps Forward enabled', () => {
    navigateViewer('a.md')
    navigateViewer('b.md')
    history.replaceState({ idx: 1 }, '', '/p/a.md')
    window.dispatchEvent(new PopStateEvent('popstate', { state: { idx: 1 } }))
    expect(history.state).toEqual({ idx: 1, max: 2 })

    // A reload starts a fresh module with the same history entry.
    resetViewerLocationForTests()
    expect(getViewerLocation()).toMatchObject({ path: 'a.md', canBack: true, canForward: true })

    // A new navigation from here still replaces the forward branch.
    navigateViewer('c.md')
    expect(getViewerLocation()).toMatchObject({ path: 'c.md', canForward: false })
    expect(history.state).toEqual({ idx: 2, max: 2 })
  })

  it('getViewerLocation returns the same object until something changes', () => {
    const first = getViewerLocation()
    expect(getViewerLocation()).toBe(first)
    navigateViewer('wiki/a.md')
    const second = getViewerLocation()
    expect(second).not.toBe(first)
    expect(getViewerLocation()).toBe(second)
  })

  it('conceptAddressUrl rewrites ?c=<concept>#<section> to /p/<concept>.md#<section>', () => {
    expect(conceptAddressUrl('/', '?c=capture/log', '#two-layers')).toBe('/p/capture/log.md#two-layers')
  })

  it('conceptAddressUrl reads an inline %23 the same as a hash', () => {
    expect(conceptAddressUrl('/', '?c=capture%2Flog%23two-layers', '')).toBe('/p/capture/log.md#two-layers')
  })

  it('conceptAddressUrl is null for an empty concept, a non-root pathname, or a missing param', () => {
    expect(conceptAddressUrl('/', '?c=', '')).toBeNull()
    expect(conceptAddressUrl('/p/x.md', '?c=capture/log', '')).toBeNull()
    expect(conceptAddressUrl('/', '', '')).toBeNull()
  })

  it('a reload with a ?c= URL rewrites it in place with no new history entry', () => {
    history.replaceState(null, '', '/?c=wiki/b#use')
    const length = history.length
    expect(getViewerLocation()).toMatchObject({ path: 'wiki/b.md', fragment: 'use', canBack: false })
    expect(window.location.pathname).toBe('/p/wiki/b.md')
    expect(history.length).toBe(length)
  })

  it('stepViewer calls history.back and history.forward', () => {
    const back = vi.spyOn(history, 'back').mockImplementation(() => {})
    const forward = vi.spyOn(history, 'forward').mockImplementation(() => {})
    stepViewer('back')
    stepViewer('forward')
    expect(back).toHaveBeenCalledTimes(1)
    expect(forward).toHaveBeenCalledTimes(1)
    back.mockRestore()
    forward.mockRestore()
  })
})
