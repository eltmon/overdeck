import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExplorerListDirResult } from '@overdeck/contracts'

const rpc = vi.hoisted(() => ({ listDir: vi.fn() }))
vi.mock('../../explorer/explorer-rpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../explorer/explorer-rpc')>()),
  listDir: rpc.listDir,
}))

const transport = vi.hoisted(() => ({ getTransport: vi.fn() }))
vi.mock('../../../lib/wsTransport', () => ({ getTransport: transport.getTransport }))

import { DocHostProvider, type DocHost } from '../docHost'
import { clearDocLinkTargetCache, useDocLinkTarget } from '../docLinkTargets'
import { useFilePathExists } from '../../../hooks/useFilePathExists'

function host(over: Partial<DocHost> = {}): DocHost {
  return {
    linkTarget: vi.fn().mockResolvedValue('file'),
    assetUrl: (_rootId, path) => `/api/asset?path=${encodeURIComponent(path)}`,
    externalAssets: false,
    resolvesFilePaths: false,
    ...over,
  }
}

function withHost(value: DocHost) {
  return ({ children }: { children: ReactNode }) => <DocHostProvider value={value}>{children}</DocHostProvider>
}

beforeEach(() => {
  clearDocLinkTargetCache()
  rpc.listDir.mockReset()
  transport.getTransport.mockReset()
})

afterEach(() => {
  clearDocLinkTargetCache()
})

describe('doc host seam (PAN-6403)', () => {
  it('useDocLinkTarget asks the doc host and not the explorer', async () => {
    const value = host()
    const { result } = renderHook(() => useDocLinkTarget('viewer:wiki', 'wiki/a.md'), { wrapper: withHost(value) })
    await waitFor(() => expect(result.current).toBe('file'))
    expect(value.linkTarget).toHaveBeenCalledWith('viewer:wiki', 'wiki/a.md')
    expect(rpc.listDir).not.toHaveBeenCalled()
  })

  it('useDocLinkTarget falls back to the explorer with no doc host', async () => {
    const listing: ExplorerListDirResult = {
      entries: [{ name: 'a.md', path: 'wiki/a.md', kind: 'file', mtimeMs: 0, ignored: false }],
      truncated: false,
      absPath: '/abs',
    }
    rpc.listDir.mockResolvedValue(listing)
    const { result } = renderHook(() => useDocLinkTarget('project:overdeck', 'wiki/a.md'))
    await waitFor(() => expect(result.current).toBe('file'))
    expect(rpc.listDir).toHaveBeenCalledTimes(1)
  })

  it('a doc host that rejects renders missing', async () => {
    const value = host({ linkTarget: vi.fn().mockRejectedValue(new Error('offline')) })
    const { result } = renderHook(() => useDocLinkTarget('viewer:wiki', 'wiki/a.md'), { wrapper: withHost(value) })
    await waitFor(() => expect(result.current).toBe('missing'))
    expect(rpc.listDir).not.toHaveBeenCalled()
  })

  it('a mounted link checks its target again when the host revision changes', async () => {
    let revision = 0
    const listeners = new Set<() => void>()
    const linkTarget = vi.fn().mockResolvedValueOnce('missing').mockResolvedValue('file')
    const value = host({
      linkTarget,
      subscribe: (onChange) => {
        listeners.add(onChange)
        return () => listeners.delete(onChange)
      },
      revision: () => revision,
    })
    const { result } = renderHook(() => useDocLinkTarget('viewer:wiki', 'assets/new.pdf'), { wrapper: withHost(value) })
    await waitFor(() => expect(result.current).toBe('missing'))

    act(() => {
      revision += 1
      for (const listener of listeners) listener()
    })

    await waitFor(() => expect(result.current).toBe('file'))
    expect(linkTarget).toHaveBeenCalledTimes(2)
  })

  it('useFilePathExists is missing and sends no request when the host resolves no file paths', async () => {
    const { result } = renderHook(() => useFilePathExists(undefined, '/etc/doc-host-seam-test.md'), {
      wrapper: withHost(host({ resolvesFilePaths: false })),
    })
    expect(result.current).toEqual({ state: 'missing' })
    await waitFor(() => expect(result.current).toEqual({ state: 'missing' }))
    expect(transport.getTransport).not.toHaveBeenCalled()
  })
})
