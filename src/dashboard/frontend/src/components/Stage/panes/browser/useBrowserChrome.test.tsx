import { act, renderHook, waitFor } from '@testing-library/react'
import type { RefObject } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { toastFn } = vi.hoisted(() => ({ toastFn: Object.assign(vi.fn(), { custom: vi.fn(), dismiss: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: toastFn }))
vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf-test' })),
}))
vi.mock('../../../Settings/browser/browserSettingsApi', () => ({ useBrowserSettings: () => ({ data: undefined }) }))

import { browserTestSnapshot } from '../../../../test-utils/browserChrome'
import type { BrowserStreamHandle } from './BrowserStreamView'
import { useBrowserChrome } from './useBrowserChrome'

// PAN-6052 (P16) WI-B6: navigate(text) is the one place text becomes a navigation (D-16a); documents go through
// the tab routes. Also the recordingState, documentPage and documentNotice outputs.

interface Call {
  readonly url: string
  readonly method: string
  readonly body: unknown
}

let calls: Call[]
let answer: { status: number; body: unknown }

beforeEach(() => {
  calls = []
  answer = { status: 200, body: browserTestSnapshot() }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : null })
      return new Response(JSON.stringify(answer.body), { status: answer.status })
    }),
  )
  toastFn.mockClear()
  toastFn.custom.mockClear()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function chrome(onError = vi.fn()) {
  const send = vi.fn(() => true)
  const streamRef = { current: { send, canvas: () => null, pageBoxToLocal: () => null } } as unknown as RefObject<BrowserStreamHandle | null>
  const { result } = renderHook(() =>
    useBrowserChrome({
      deckKey: 'deck',
      pane: { paneId: 'p', paneType: 'browser', label: 'Browser', createdAt: 0 },
      owner: { kind: 'issue', issueId: 'PAN-1' },
      tabId: 'tab-1',
      snapshot: browserTestSnapshot(),
      control: null,
      streamRef,
      onError,
    }),
  )
  return { result, send, onError }
}

describe('navigate (D-16a)', () => {
  it('posts a document address to the navigate route and sends nothing on the stream', async () => {
    const { result, send } = chrome()
    act(() => result.current.value.actions.navigate('file:///p/site/index.html'))
    await waitFor(() => expect(calls).toEqual([{ url: '/api/browser/tabs/tab-1/navigate', method: 'POST', body: { url: 'file:///p/site/index.html' } }]))
    expect(send).not.toHaveBeenCalled()
  })

  it('posts a typed absolute path as a file address', async () => {
    const { result } = chrome()
    act(() => result.current.value.actions.navigate('/home/u/p/site/index.html'))
    await waitFor(() => expect(calls[0]?.body).toEqual({ url: 'file:///home/u/p/site/index.html' }))
  })

  it("toasts the route's message when it refuses the document", async () => {
    answer = { status: 403, body: { error: 'document_outside_projects', message: 'Overdeck opens files inside your registered projects only.' } }
    const { result } = chrome()
    act(() => result.current.value.actions.navigate('/etc/passwd.html'))
    await waitFor(() => expect(toastFn).toHaveBeenCalledWith('Overdeck opens files inside your registered projects only.'))
  })

  it('sends web addresses on the stream', () => {
    const { result, send } = chrome()
    act(() => result.current.value.actions.navigate('example.com'))
    expect(send).toHaveBeenCalledWith({ type: 'navigate', url: 'https://example.com/' })
    expect(calls).toEqual([])
  })
})

describe('P16 outputs', () => {
  it('keeps the document page, toasts a document notice and tracks the recording', () => {
    const { result, onError } = chrome()
    const document = { address: 'file:///p/site/index.html', name: 'index.html', shareable: true }
    act(() => result.current.handleOutput({ type: 'documentPage', document }))
    expect(result.current.value.documentPage).toEqual(document)
    act(() => result.current.handleOutput({ type: 'documentNotice', message: 'This page asked for .env, which is outside its folder.' }))
    expect(toastFn).toHaveBeenCalledWith('This page asked for .env, which is outside its folder.')

    const recording = { startedAt: '2026-12-06T10:00:00.000Z', endsAt: '2026-12-06T10:30:00.000Z', by: 'user' as const, frameRate: 30 as const, showInput: true }
    act(() => result.current.handleOutput({ type: 'recordingState', recording, ended: null }))
    expect(result.current.value.recording).toEqual(recording)
    const capture = {
      name: 'browser-recording-shop-test-20261206T101500Z-0a1b2c3d.webm',
      kind: 'recording' as const,
      path: '/c/x.webm',
      mimeType: 'video/webm',
      sizeBytes: 10,
      createdAt: '',
      pageUrl: null,
    }
    act(() => result.current.handleOutput({ type: 'recordingState', recording: null, ended: { reason: 'duration_limit', capture, message: 'The recording reached 30 minutes and was saved.' } }))
    expect(result.current.value.recording).toBeNull()
    expect(toastFn.custom).toHaveBeenCalledTimes(1)
    act(() => result.current.handleOutput({ type: 'recordingState', recording: null, ended: { reason: 'failed', capture: null, message: 'The recording could not be saved.' } }))
    expect(onError).toHaveBeenCalledWith('The recording could not be saved.')
  })
})

describe('newTab with a profile and a machine (PAN-7711)', () => {
  const options = { profileId: 'work', executionHost: { kind: 'linked', environmentId: 'env-1', label: 'Desk' } } as const

  it('opens the tab there and then calls onOpened', async () => {
    answer = { status: 201, body: browserTestSnapshot({ tabId: 'tab-2' }) }
    const { result } = chrome()
    const onOpened = vi.fn()
    act(() => result.current.value.actions.newTab('https://a.test/', { ...options, onOpened }))
    await waitFor(() => expect(onOpened).toHaveBeenCalledOnce())
    expect(calls[0]).toEqual({ url: '/api/browser/tabs', method: 'POST', body: { owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/', ...options } })
  })

  it('never calls onOpened after a refused open', async () => {
    answer = { status: 409, body: { error: 'tab_limit_reached', message: 'Too many browser tabs are open.' } }
    const { result, onError } = chrome()
    const onOpened = vi.fn()
    act(() => result.current.value.actions.newTab('https://a.test/', { ...options, onOpened }))
    await waitFor(() => expect(onError).toHaveBeenCalledOnce())
    expect(onOpened).not.toHaveBeenCalled()
  })
})
