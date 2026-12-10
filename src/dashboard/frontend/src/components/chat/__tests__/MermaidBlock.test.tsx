/** PAN-6400 WI-8: a mermaid fence in a located preview renders as an image under the viewer's guard. */
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const renderMock = vi.hoisted(() => vi.fn<(id: string, text: string, theme: 'light' | 'dark') => Promise<string>>())

vi.mock('../../explorer/viewers/mermaid/renderMermaid', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../explorer/viewers/mermaid/renderMermaid')>()),
  renderMermaid: renderMock,
}))

import { MermaidBlock } from '../MermaidBlock'

afterEach(() => {
  renderMock.mockReset()
})

describe('MermaidBlock', () => {
  it('MermaidBlock renders the svg renderMermaid returns as an image with a data URL', async () => {
    renderMock.mockResolvedValue('<svg xmlns="http://www.w3.org/2000/svg"><text>A</text></svg>')

    render(<MermaidBlock code={'graph TD\n  A --> B'} />)

    const img = await screen.findByTestId('mermaid-block')
    expect(img.tagName).toBe('IMG')
    expect(img.getAttribute('src')?.startsWith('data:image/svg+xml')).toBe(true)
    expect(renderMock).toHaveBeenCalledWith(expect.stringMatching(/^mermaid-/), 'graph TD\n  A --> B', expect.stringMatching(/^(light|dark)$/))
    expect(document.querySelector('svg')).toBeNull()
  })

  it('MermaidBlock shows the source when rendering fails', async () => {
    let reject: (reason: unknown) => void = () => {}
    renderMock.mockReturnValue(new Promise<string>((_, r) => { reject = r }))

    render(<MermaidBlock code="graph TD; A-->" />)

    expect(screen.getByText('graph TD; A-->').tagName).toBe('CODE')
    reject(new Error('Parse error'))
    await vi.waitFor(() => expect(renderMock).toHaveBeenCalledTimes(1))
    await Promise.resolve()
    expect(screen.getByText('graph TD; A-->').tagName).toBe('CODE')
    expect(screen.queryByTestId('mermaid-block')).toBeNull()
  })

  it('MermaidBlock does not render text that trips the guard', () => {
    render(<MermaidBlock code="graph TD; A[<img src=x>]" />)

    expect(renderMock).not.toHaveBeenCalled()
    expect(screen.getByText('graph TD; A[<img src=x>]').tagName).toBe('CODE')
    expect(document.querySelector('img')).toBeNull()
  })
})
