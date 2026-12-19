import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const codeLink = vi.hoisted(() => vi.fn())
vi.mock('../../explorer-rpc', () => ({
  codeLink,
  explorerErrorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))
const toastSuccess = vi.hoisted(() => vi.fn())
const toastError = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: toastError } }))

import { copyCodeLink } from '../copyCodeLink'

const LINK = 'https://links.overdeck.ai/open#repo=github.com%2Facme%2Fwidget&path=src%2Fa.ts&line=3&ref=abc'
let writeText: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.clearAllMocks()
  writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('copyCodeLink', () => {
  it('copies the link with the line and toasts Copied link', async () => {
    codeLink.mockResolvedValue({ url: LINK, repo: 'github.com/acme/widget', path: 'src/a.ts', ref: 'abc', warnings: [] })
    await copyCodeLink('issue:PAN-1', 'src/a.ts', 3)
    expect(codeLink).toHaveBeenCalledWith('issue:PAN-1', 'src/a.ts', { line: 3 })
    expect(writeText).toHaveBeenCalledWith(LINK)
    expect(toastSuccess).toHaveBeenCalledWith('Copied link', undefined)
  })

  it('puts an unpushed warning in the toast description', async () => {
    codeLink.mockResolvedValue({ url: LINK, repo: 'github.com/acme/widget', path: 'src/a.ts', ref: 'abc', warnings: ['unpushed'] })
    await copyCodeLink('issue:PAN-1', 'src/a.ts')
    expect(toastSuccess).toHaveBeenCalledWith('Copied link', {
      description: "This commit isn't on any remote branch, so other checkouts may not have it.",
    })
  })

  it('toasts the failure when the RPC rejects', async () => {
    codeLink.mockRejectedValue(new Error("a.ts is in a repository with no origin remote, so it has no portable link"))
    await copyCodeLink('issue:PAN-1', 'a.ts')
    expect(writeText).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledWith(
      "Couldn't copy link: a.ts is in a repository with no origin remote, so it has no portable link",
    )
  })
})
