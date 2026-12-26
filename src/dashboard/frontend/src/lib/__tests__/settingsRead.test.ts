import { afterEach, describe, expect, it, vi } from 'vitest'

import { readSettings } from '../settingsRead'

describe('readSettings (PAN-7369)', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  function stubFetch() {
    const answers: Array<{ resolve: (response: Response) => void; reject: (error: unknown) => void }> = []
    const fetchMock = vi.fn((_input: string, _init?: RequestInit) => new Promise<Response>((resolve, reject) => { answers.push({ resolve, reject }) }))
    vi.stubGlobal('fetch', fetchMock)
    return { fetchMock, answers }
  }

  it('sends one request for readers that overlap, and a new one after the answer', async () => {
    const { fetchMock, answers } = stubFetch()
    const first = [readSettings(), readSettings(), readSettings()]
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/settings')
    answers[0]!.resolve(Response.json({ ui: { theme: 'ledger' } }))
    for (const read of first) await expect(read).resolves.toEqual({ ui: { theme: 'ledger' } })

    const later = readSettings()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    answers[1]!.resolve(Response.json({ ui: { theme: 'broadsheet' } }))
    await expect(later).resolves.toEqual({ ui: { theme: 'broadsheet' } })
  })

  it('gives null for an answer that is not OK', async () => {
    const { answers } = stubFetch()
    const read = readSettings()
    answers[0]!.resolve(new Response('starting', { status: 503 }))
    await expect(read).resolves.toBeNull()
  })

  it('rejects on a network error and reads again after it', async () => {
    const { fetchMock, answers } = stubFetch()
    const failed = readSettings()
    answers[0]!.reject(new TypeError('Failed to fetch'))
    await expect(failed).rejects.toThrow('Failed to fetch')
    const again = readSettings()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    answers[1]!.resolve(Response.json({}))
    await expect(again).resolves.toEqual({})
  })

  it('has a time limit, so a hung read cannot hold the later readers', () => {
    const { fetchMock, answers } = stubFetch()
    void readSettings()
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)
    answers[0]!.resolve(Response.json({}))
  })
})
