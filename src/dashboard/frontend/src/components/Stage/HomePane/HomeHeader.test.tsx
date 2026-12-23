import { afterEach, describe, it, expect, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import { HomeHeader } from './HomeHeader'

afterEach(() => {
  cleanup()
})

describe('HomeHeader (PAN-5294 G-D2)', () => {
  it('renders the title in display-lg with the meta slot', () => {
    render(
      <HomeHeader
        title="Overdeck"
        projectKey="overdeck"
        meta={<div data-testid="meta-slot" />}
      />,
    )

    const heading = screen.getByRole('heading', { name: 'Overdeck' })
    expect(heading).toHaveClass('display-lg')
    expect(heading).not.toHaveTextContent('#')
    expect(screen.getByTestId('meta-slot')).toBeInTheDocument()
  })

  it('wraps a long title in its own span, so it can take two lines, and keeps the full name in the tooltip (PAN-6977)', () => {
    render(<HomeHeader title="t2o-structured-editor" path="/home/u/Projects/t2o" />)
    const heading = screen.getByRole('heading', { name: 't2o-structured-editor' })
    expect(heading.firstElementChild?.tagName).toBe('SPAN')
    expect(heading.firstElementChild).toHaveTextContent(/^t2o-structured-editor$/)
    expect(heading.getAttribute('title')).toMatch(/^t2o-structured-editor · /)
    expect(heading.firstElementChild).not.toHaveAttribute('data-break-anywhere')
  })

  it('breaks inside a word only when breaking at spaces and hyphens would need a third line (PAN-6977)', () => {
    const heights = { scroll: 97, client: 64 }
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => heights.scroll)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => heights.client)
    const view = render(<HomeHeader title="t2o-structured-editor" />)
    const text = () => screen.getByRole('heading', { name: 't2o-structured-editor' }).firstElementChild
    expect(text()).toHaveAttribute('data-break-anywhere', '')
    heights.scroll = 64
    view.rerender(<HomeHeader title="t2o-structured-editor-2" />)
    expect(screen.getByRole('heading', { name: 't2o-structured-editor-2' }).firstElementChild).not.toHaveAttribute('data-break-anywhere')
    vi.restoreAllMocks()
  })

  it('holds the tile, title and every slot inside one header', () => {
    render(
      <HomeHeader
        title="Mind Your Now"
        path="/home/someone/Projects/myn"
        projectKey="mind-your-now"
        actions={<button type="button">Act</button>}
        meta={<div data-testid="meta-slot" />}
        composer={<div data-testid="composer-slot" />}
        facts={<div data-testid="facts-slot" />}
        tools={<div data-testid="tools-slot" />}
      />,
    )

    const band = within(screen.getByRole('banner', { name: 'Project header' }))
    expect(band.getByText('MY')).toHaveStyle({ backgroundColor: '#be185d' })
    expect(band.getByRole('heading', { name: 'Mind Your Now' })).toHaveAttribute('title', 'Mind Your Now · ~/Projects/myn')
    expect(band.getByRole('button', { name: 'Act' })).toBeInTheDocument()
    const slots = ['meta-slot', 'composer-slot', 'facts-slot', 'tools-slot']
    expect([...screen.getByRole('banner').querySelectorAll('[data-testid]')].map((el) => el.getAttribute('data-testid'))).toEqual(slots)
  })

  it('shows the muted mark and no pencil on the no-project deck', () => {
    render(<HomeHeader title="No project" />)

    expect(screen.getByText('–')).toHaveClass('bg-muted')
    expect(screen.getByRole('heading', { name: 'No project' })).toHaveAttribute('title', 'No project')
    expect(screen.queryByRole('button', { name: /^Rename/ })).not.toBeInTheDocument()
  })

  it('shows the rename error as an alert in the band', () => {
    const rename = {
      editing: false, draftName: '', error: 'Name taken', pending: false, inputRef: { current: null },
      begin: vi.fn(), change: vi.fn(), commit: vi.fn(), cancel: vi.fn(),
    }
    render(<HomeHeader title="Overdeck" projectKey="overdeck" rename={rename} />)

    const band = within(screen.getByRole('banner', { name: 'Project header' }))
    expect(band.getAllByRole('alert').map((el) => el.textContent)).toEqual(['Name taken'])
  })
})
