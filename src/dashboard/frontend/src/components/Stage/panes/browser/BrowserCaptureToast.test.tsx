import type { BrowserCapture } from '@overdeck/contracts'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { custom: vi.fn(), dismiss: vi.fn() }) }))

import { BrowserCaptureToast, CAPTURE_TOO_LARGE_TO_ATTACH } from './BrowserCaptureToast'

// PAN-6052 (P16) WI-A8: the saved-capture toast (D-10, D-15).

const capture = (over: Partial<BrowserCapture> = {}): BrowserCapture => ({
  name: 'browser-screenshot-shop-test-20261206T101500Z-0a1b2c3d.png',
  kind: 'screenshot',
  path: '/home/ada/.overdeck/browser/captures/browser-screenshot-shop-test-20261206T101500Z-0a1b2c3d.png',
  mimeType: 'image/png',
  sizeBytes: 1024,
  createdAt: '2026-12-06T10:15:00.000Z',
  pageUrl: 'https://shop.test/',
  ...over,
})

const conversation = { kind: 'conversation', name: 'chat-1' } as const
const issue = { kind: 'issue', issueId: 'PAN-1' } as const

const actionNames = () => screen.getAllByRole('button').map((button) => button.textContent)

describe('BrowserCaptureToast', () => {
  it('offers Attach to chat for a screenshot of a conversation-owned tab', () => {
    render(<BrowserCaptureToast capture={capture()} owner={conversation} deckKey="deck-1" onDismiss={() => undefined} />)
    expect(screen.getByText('Screenshot saved')).toBeInTheDocument()
    expect(actionNames()).toEqual(['Attach to chat', 'Copy path', 'Show in folder', 'Open'])
    expect(screen.getByRole('button', { name: 'Attach to chat' })).toBeEnabled()
  })

  it('disables Attach to chat over 5 MiB and says why', () => {
    render(<BrowserCaptureToast capture={capture({ sizeBytes: 6 * 1024 * 1024 })} owner={conversation} deckKey="deck-1" onDismiss={() => undefined} />)
    expect(screen.getByRole('button', { name: 'Attach to chat' })).toBeDisabled()
    expect(screen.getByText(CAPTURE_TOO_LARGE_TO_ATTACH)).toBeInTheDocument()
    expect(CAPTURE_TOO_LARGE_TO_ATTACH).toBe("Screenshots over 5 MiB can't be attached. Copy the path instead.")
  })

  it('offers no Attach for a recording or a tab no conversation owns', () => {
    const recording = capture({ kind: 'recording', name: 'browser-recording-shop-test-20261206T101500Z-0a1b2c3d.webm', mimeType: 'video/webm' })
    const { unmount } = render(<BrowserCaptureToast capture={recording} truncated owner={conversation} deckKey="deck-1" note="The tab closed, so the recording was saved." onDismiss={() => undefined} />)
    expect(screen.getByText('Recording saved (stopped at the 500 MiB limit)')).toBeInTheDocument()
    expect(screen.getByText('The tab closed, so the recording was saved.')).toBeInTheDocument()
    expect(actionNames()).toEqual(['Copy path', 'Show in folder', 'Open'])
    unmount()
    render(<BrowserCaptureToast capture={capture()} owner={issue} deckKey="deck-1" onDismiss={() => undefined} />)
    expect(actionNames()).toEqual(['Copy path', 'Show in folder', 'Open'])
  })
})
