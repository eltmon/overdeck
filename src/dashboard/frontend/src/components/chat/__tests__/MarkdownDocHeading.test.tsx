import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { headingRenderer, SectionLinkProvider, type SectionLinkHost } from '../MarkdownDocHeading'

const H2 = headingRenderer(2)

const host: SectionLinkHost = { addressFor: (id) => `capture/log#${id}` }

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('headingRenderer', () => {
  it('renders a copy button named for the section id', () => {
    render(
      <SectionLinkProvider value={host}>
        <H2 data-heading-id="two-layers">Two layers</H2>
      </SectionLinkProvider>,
    )
    expect(screen.getByRole('button', { name: 'Copy link to section two-layers' })).toBeInTheDocument()
  })

  it('clicking the button copies the host address and shows Copied', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    render(
      <SectionLinkProvider value={host}>
        <H2 data-heading-id="two-layers">Two layers</H2>
      </SectionLinkProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Copy link to section two-layers' }))
    expect(writeText).toHaveBeenCalledWith('capture/log#two-layers')
    expect(await screen.findByText('Copied')).toBeInTheDocument()
  })

  it('a rejected write shows the selectable address instead', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'))
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    render(
      <SectionLinkProvider value={host}>
        <H2 data-heading-id="two-layers">Two layers</H2>
      </SectionLinkProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Copy link to section two-layers' }))
    await waitFor(() => expect(screen.getByText('Copy this address:')).toBeInTheDocument())
    expect(screen.getByText('capture/log#two-layers')).toBeInTheDocument()
  })

  it('renders nothing extra without a provider', () => {
    render(<H2 data-heading-id="two-layers">Two layers</H2>)
    expect(screen.queryByRole('button', { name: /Copy link to section/ })).toBeNull()
  })

  it('renders nothing extra without an explicit id', () => {
    render(
      <SectionLinkProvider value={host}>
        <H2>Plain</H2>
      </SectionLinkProvider>,
    )
    expect(screen.queryByRole('button', { name: /Copy link to section/ })).toBeNull()
  })
})
