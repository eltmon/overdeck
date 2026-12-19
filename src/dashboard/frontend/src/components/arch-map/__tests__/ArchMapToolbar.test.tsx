import { describe, expect, it, vi, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { EMPTY_IMPACT_INPUTS, type ArchMapSummary, type ImpactInputs } from '@overdeck/contracts'
import { ArchMapToolbar } from '../ArchMapToolbar'

const summary = (name: string, errors: string[] = []): ArchMapSummary => ({
  name,
  title: name === 'architecture' ? 'Overview' : null,
  file: `/p/.pan/maps/${name}.map.json`,
  boxes: 3,
  edges: 1,
  errors,
})

function setup(inputs: ImpactInputs, maps: ArchMapSummary[] = [summary('architecture')]) {
  const onInputsChange = vi.fn()
  const onMapChange = vi.fn()
  render(
    <ArchMapToolbar
      maps={maps}
      defaultMap="architecture"
      mapName="architecture"
      inputs={inputs}
      onMapChange={onMapChange}
      onInputsChange={onInputsChange}
    />,
  )
  return { onInputsChange, onMapChange }
}

afterEach(cleanup)

describe('ArchMapToolbar (PAN-6725 FR-4)', () => {
  it('sets and clears Changed since without touching the other inputs', () => {
    const inputs = { ...EMPTY_IMPACT_INPUTS, issues: ['PAN-1'] }
    const { onInputsChange } = setup(inputs)
    fireEvent.click(screen.getByRole('button', { name: '7d' }))
    expect(onInputsChange).toHaveBeenLastCalledWith({ ...inputs, since: '7d' })
    cleanup()
    const second = setup({ ...inputs, since: '7d' })
    fireEvent.click(screen.getByRole('button', { name: 'Off' }))
    expect(second.onInputsChange).toHaveBeenLastCalledWith({ ...inputs, since: null })
  })

  it('adds a typed issue id uppercased and refuses text that is not one', () => {
    const { onInputsChange } = setup(EMPTY_IMPACT_INPUTS)
    const field = screen.getByLabelText('Add issue')
    fireEvent.change(field, { target: { value: 'pan-7' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(onInputsChange).toHaveBeenCalledWith({ ...EMPTY_IMPACT_INPUTS, issues: ['PAN-7'] })
    onInputsChange.mockClear()
    fireEvent.change(field, { target: { value: 'x' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(onInputsChange).not.toHaveBeenCalled()
    expect(screen.getByText('Not an issue id')).toBeInTheDocument()
  })

  it('removes only the chip that was clicked', () => {
    const inputs = { ...EMPTY_IMPACT_INPUTS, ranges: ['a..b', 'c..d'] }
    const { onInputsChange } = setup(inputs)
    fireEvent.click(screen.getByRole('button', { name: 'Remove a..b' }))
    expect(onInputsChange).toHaveBeenCalledWith({ ...inputs, ranges: ['c..d'] })
  })

  it('shows a since value that is not a preset as a chip with no preset pressed', () => {
    setup({ ...EMPTY_IMPACT_INPUTS, since: '14d' })
    expect(screen.getByText('since 14d')).toBeInTheDocument()
    expect(screen.queryAllByRole('button', { pressed: true })).toHaveLength(0)
  })

  it('hides the map picker with one valid map and stores the default map as null', () => {
    setup(EMPTY_IMPACT_INPUTS, [summary('architecture'), summary('broken', ['bad'])])
    expect(screen.queryByRole('combobox')).toBeNull()
    cleanup()
    const { onMapChange } = setup(EMPTY_IMPACT_INPUTS, [summary('architecture'), summary('pipeline')])
    const picker = screen.getByLabelText('Architecture map')
    fireEvent.change(picker, { target: { value: 'pipeline' } })
    expect(onMapChange).toHaveBeenLastCalledWith('pipeline')
    fireEvent.change(picker, { target: { value: 'architecture' } })
    expect(onMapChange).toHaveBeenLastCalledWith(null)
  })
})
