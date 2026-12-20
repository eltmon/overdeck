import { afterEach, describe, it, expect, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { HomeHeader } from './HomeHeader'

vi.mock('../../CommandDeck/ProjectSettingsDisclosure', () => ({
  ProjectSettingsSection: ({ projectKey }: { projectKey: string }) => (
    <div data-testid="project-settings-section" data-project={projectKey} />
  ),
}))

afterEach(() => {
  cleanup()
})

describe('HomeHeader (PAN-5294 G-D2)', () => {
  it('renders the title in display-lg with the repository subtitle and the meta slot', () => {
    render(
      <HomeHeader
        title="Overdeck"
        subtitle="eltmon/overdeck"
        projectKey="overdeck"
        meta={<div data-testid="meta-slot" />}
      />,
    )

    const heading = screen.getByRole('heading', { name: 'Overdeck' })
    expect(heading).toHaveClass('display-lg')
    expect(heading).not.toHaveTextContent('#')
    expect(screen.getByText('eltmon/overdeck')).toBeInTheDocument()
    expect(screen.getByTestId('meta-slot')).toBeInTheDocument()
  })

  it('holds the tile, title and every slot inside one header', () => {
    render(
      <HomeHeader
        title="Mind Your Now"
        path="/home/someone/Projects/myn"
        projectKey="mind-your-now"
        actions={<button type="button">Act</button>}
        meta={<div data-testid="meta-slot" />}
        facts={<div data-testid="facts-slot" />}
        tools={<div data-testid="tools-slot" />}
      />,
    )

    const band = within(screen.getByRole('banner', { name: 'Project header' }))
    expect(band.getByText('MY')).toHaveStyle({ backgroundColor: '#be185d' })
    expect(band.getByRole('heading', { name: 'Mind Your Now' })).toHaveAttribute('title', 'Mind Your Now · ~/Projects/myn')
    expect(band.getByRole('button', { name: 'Act' })).toBeInTheDocument()
    for (const slot of ['meta-slot', 'facts-slot', 'tools-slot']) expect(band.getByTestId(slot)).toBeInTheDocument()
  })

  it('shows the muted mark and no pencil on the no-project deck', () => {
    render(<HomeHeader title="No project" />)

    expect(screen.getByText('–')).toHaveClass('bg-muted')
    expect(screen.getByRole('heading', { name: 'No project' })).toHaveAttribute('title', 'No project')
    expect(screen.queryByRole('button', { name: /^Rename/ })).not.toBeInTheDocument()
  })

  it('shows the rename error and the launch error as alerts in the band', () => {
    const rename = {
      editing: false, draftName: '', error: 'Name taken', pending: false, inputRef: { current: null },
      begin: vi.fn(), change: vi.fn(), commit: vi.fn(), cancel: vi.fn(),
    }
    render(<HomeHeader title="Overdeck" projectKey="overdeck" rename={rename} errorText="Unknown project: overdeck" />)

    const band = within(screen.getByRole('banner', { name: 'Project header' }))
    expect(band.getAllByRole('alert').map((el) => el.textContent)).toEqual(['Name taken', 'Unknown project: overdeck'])
  })

  it('opens the project settings modal from the Settings button and closes it on Escape', () => {
    render(<HomeHeader title="Overdeck" projectKey="overdeck" />)

    expect(screen.queryByRole('dialog', { name: 'Project settings' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))

    const dialog = screen.getByRole('dialog', { name: 'Project settings' })
    expect(within(dialog).getByTestId('project-settings-section')).toHaveAttribute('data-project', 'overdeck')

    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Project settings' })).not.toBeInTheDocument()
  })

  it('renders no Settings button without a project key', () => {
    render(<HomeHeader title="No project" />)

    expect(screen.getByRole('heading', { name: 'No project' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Settings' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('project-settings-section')).not.toBeInTheDocument()
  })
})
