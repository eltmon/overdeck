import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MarkdownHeadingBase } from '../headingLevels'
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

  it('keeps the level of a document, and stands below the message in a conversation (PAN-8432)', () => {
    const levels = ([1, 2, 3, 4, 5, 6] as const).map((level) => headingRenderer(level))
    const all = <>{levels.map((Heading, index) => <Heading key={index}>{`Title ${index + 1}`}</Heading>)}</>
    const view = render(all)
    for (const heading of screen.getAllByRole('heading')) expect(heading).not.toHaveAttribute('aria-level')
    view.rerender(<MarkdownHeadingBase.Provider value={3}>{all}</MarkdownHeadingBase.Provider>)
    const headings = screen.getAllByRole('heading')
    expect(headings.map((heading) => heading.getAttribute('aria-level'))).toEqual(['4', '4', '5', '6', '6', '6'])
    expect(headings.map((heading) => heading.tagName)).toEqual(['H1', 'H2', 'H3', 'H4', 'H5', 'H6'])
  })
})
