import type { BrowserDesignStateOutput, BrowserDesignStyleProperty } from '@overdeck/contracts'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { StylePanel } from '../StylePanel'
import type { DesignMode } from '../useDesignMode'

// PAN-6040 (WI-17b): the Style panel sends live style tweaks to the overlay.

const PROPERTIES: readonly BrowserDesignStyleProperty[] = [
  'font-family', 'font-size', 'font-weight', 'line-height', 'color', 'background-color', 'opacity',
  'border-radius', 'border-color', 'border-width', 'width', 'height', 'padding', 'margin', 'gap',
]

const seed = (over: Partial<Record<BrowserDesignStyleProperty, string>> = {}) =>
  ({ ...Object.fromEntries(PROPERTIES.map((property) => [property, '0px'])), width: '200px', height: '100px', 'font-family': 'serif', color: 'rgb(255, 0, 0)', ...over }) as Record<BrowserDesignStyleProperty, string>

function mode(state: Partial<BrowserDesignStateOutput> = {}) {
  const setStyle = vi.fn()
  const design = {
    on: true,
    tool: 'select',
    state: { type: 'designState', active: true, styleSeed: seed(), styleChanges: [], ...state },
    setStyle,
  } as unknown as DesignMode
  return { design, setStyle }
}

describe('StylePanel', () => {
  it('seeds the controls from the first selected element', () => {
    render(<StylePanel design={mode().design} />)
    expect(screen.getByRole('textbox', { name: 'Width (width)' })).toHaveValue('200px')
    expect(screen.getByRole('combobox', { name: 'Font (font-family)' })).toHaveValue('serif')
    expect(screen.getByLabelText('Text (color) picker')).toHaveValue('#ff0000')
  })

  it("sends designStyle for '12px' entered in Margin", () => {
    const { design, setStyle } = mode()
    render(<StylePanel design={design} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Margin (margin)' }), { target: { value: '12px' } })
    expect(setStyle).toHaveBeenCalledWith('margin', '12px')
    expect(screen.getByRole('textbox', { name: 'Margin (margin)' })).toHaveValue('12px')
  })

  it('lists changes as property: old → new, and Undo sends null', () => {
    const { design, setStyle } = mode({ styleChanges: [{ property: 'margin', previousValue: '0px', value: '12px' }] })
    render(<StylePanel design={design} />)
    expect(screen.getByRole('list', { name: 'Style changes' })).toHaveTextContent('margin: 0px → 12px')
    expect(screen.getByRole('textbox', { name: 'Margin (margin)' }).className).toMatch(/changed/)
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(setStyle).toHaveBeenCalledWith('margin', null)
  })

  it('keeps the seeded ratio with the aspect lock on', () => {
    const { design, setStyle } = mode()
    render(<StylePanel design={design} />)
    fireEvent.click(screen.getByRole('button', { name: 'Lock aspect ratio' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Width (width)' }), { target: { value: '100px' } })
    expect(setStyle).toHaveBeenNthCalledWith(1, 'width', '100px')
    expect(setStyle).toHaveBeenNthCalledWith(2, 'height', '50px')
  })

  it('changes only one dimension with the lock off', () => {
    const { design, setStyle } = mode()
    render(<StylePanel design={design} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Height (height)' }), { target: { value: '40px' } })
    expect(setStyle).toHaveBeenCalledTimes(1)
    expect(setStyle).toHaveBeenCalledWith('height', '40px')
  })
})
