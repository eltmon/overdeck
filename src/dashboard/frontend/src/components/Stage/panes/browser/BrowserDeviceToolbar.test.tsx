import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { browserTestSnapshot, fakeBrowserChrome, renderWithBrowserChrome } from '../../../../test-utils/browserChrome'
import { BrowserDeviceToolbar } from './BrowserDeviceToolbar'
import { BrowserViewportResizeHandles } from './BrowserViewportResizeHandles'

// PAN-6039 (WI-25, FR-8): the device toolbar and Freeform handles.

describe('BrowserDeviceToolbar', () => {
  it('picks iPhone SE when it opens on a Fill tab', () => {
    const chrome = fakeBrowserChrome()
    renderWithBrowserChrome(<BrowserDeviceToolbar />, chrome)
    expect(chrome.actions.setViewport).toHaveBeenCalledWith({ _tag: 'Preset', presetId: 'iphone-se', orientation: 'portrait' })
  })

  it('refuses a width over 3840 and shows the limit', () => {
    const chrome = fakeBrowserChrome({ snapshot: browserTestSnapshot({ viewportSetting: { _tag: 'Freeform', width: 800, height: 600 } }) })
    renderWithBrowserChrome(<BrowserDeviceToolbar />, chrome)
    const width = screen.getByRole('textbox', { name: 'Width' })
    fireEvent.change(width, { target: { value: '5000' } })
    fireEvent.keyDown(width, { key: 'Enter' })
    expect(chrome.actions.setViewport).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toMatch(/240-3840/)
    fireEvent.change(width, { target: { value: '1000' } })
    fireEvent.keyDown(width, { key: 'Enter' })
    expect(chrome.actions.setViewport).toHaveBeenCalledWith({ _tag: 'Freeform', width: 1000, height: 600 })
  })

  it('rotates a preset to the other orientation, and keeps the aspect when locked', () => {
    const chrome = fakeBrowserChrome({ snapshot: browserTestSnapshot({ viewportSetting: { _tag: 'Preset', presetId: 'ipad-air', orientation: 'portrait' } }) })
    renderWithBrowserChrome(<BrowserDeviceToolbar />, chrome)
    fireEvent.click(screen.getByRole('button', { name: 'Rotate' }))
    expect(chrome.actions.setViewport).toHaveBeenCalledWith({ _tag: 'Preset', presetId: 'ipad-air', orientation: 'landscape' })
    fireEvent.click(screen.getByRole('button', { name: 'Lock aspect ratio' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Width' }), { target: { value: '410' } })
    expect((screen.getByRole('textbox', { name: 'Height' }) as HTMLInputElement).value).toBe('590')
  })

  it('switches between Fill, a preset and Freeform from the select', () => {
    const chrome = fakeBrowserChrome({ snapshot: browserTestSnapshot({ viewportSetting: { _tag: 'Freeform', width: 800, height: 600 } }) })
    renderWithBrowserChrome(<BrowserDeviceToolbar />, chrome)
    const select = screen.getByRole('combobox', { name: 'Viewport' })
    fireEvent.change(select, { target: { value: 'pixel-7' } })
    expect(chrome.actions.setViewport).toHaveBeenLastCalledWith({ _tag: 'Preset', presetId: 'pixel-7', orientation: 'portrait' })
    fireEvent.change(select, { target: { value: 'fill' } })
    expect(chrome.actions.setViewport).toHaveBeenLastCalledWith({ _tag: 'Fill' })
  })
})

describe('BrowserViewportResizeHandles', () => {
  it('sends a Freeform size for an arrow key on the width handle', () => {
    const chrome = fakeBrowserChrome({
      snapshot: browserTestSnapshot({ viewportSetting: { _tag: 'Freeform', width: 800, height: 600 } }),
      stream: () => ({ send: () => true, canvas: () => null, pageBoxToLocal: (box) => ({ left: 0, top: 0, width: box.width / 2, height: box.height / 2 }) }),
    })
    renderWithBrowserChrome(<BrowserViewportResizeHandles />, chrome)
    fireEvent.keyDown(screen.getByRole('button', { name: 'Resize width. Use arrow keys to resize.' }), { key: 'ArrowRight' })
    expect(chrome.actions.setViewport).toHaveBeenCalledWith({ _tag: 'Freeform', width: 810, height: 600 })
  })
})
