import { renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getBrowserTab: vi.fn(async (_tabId: string) => ({ tabId: _tabId })), listOwnerTabs: vi.fn(), openBrowserTab: vi.fn() }))
vi.mock('../../../../lib/browserTabsApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/browserTabsApi')>()),
  ...api,
}))

import type { WorkspacePane } from '../../../../lib/panesStore'
import { useBrowserTab } from './useBrowserTab'

// PAN-6042 D-16: a pane retargeted by a reveal binds the new tab without resolving again.

const pane = (browserTabId: string): WorkspacePane =>
  ({ paneId: 'browser-1', paneType: 'browser', label: 'Browser', createdAt: 0, browserOwner: { kind: 'conversation', name: 'c1' }, browserTabId }) as WorkspacePane

describe('useBrowserTab', () => {
  it('adopts an external browserTabId change', async () => {
    const hook = renderHook(({ current }) => useBrowserTab(current, 'demo'), { initialProps: { current: pane('tab-a') } })
    await waitFor(() => expect(hook.result.current.tabId).toBe('tab-a'))
    hook.rerender({ current: pane('tab-b') })
    await waitFor(() => expect(hook.result.current.tabId).toBe('tab-b'))
    expect(api.getBrowserTab).toHaveBeenCalledTimes(1)
    expect(api.listOwnerTabs).not.toHaveBeenCalled()
  })
})
