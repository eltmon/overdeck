import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { BrowserSelectMenu, type BrowserSelectMenuOffer } from './BrowserSelectMenu'

// PAN-6038 (WI-18): the Overdeck-drawn <select> menu.

const MENU: BrowserSelectMenuOffer = {
  id: 'select-1',
  options: [
    { label: 'Alpha', disabled: false },
    { label: 'Bravo', disabled: true },
    { label: 'Charlie', disabled: false },
  ],
  selectedIndex: 0,
  x: 20,
  y: 20,
  width: 200,
  height: 30,
}

const renderMenu = () => {
  const onChoose = vi.fn()
  const onClose = vi.fn()
  render(<BrowserSelectMenu menu={MENU} anchor={{ left: 10, top: 10, width: 100, height: 15 }} onChoose={onChoose} onClose={onClose} />)
  return { onChoose, onClose }
}

describe('BrowserSelectMenu', () => {
  it('lists the options under the select, marks the selected one, and chooses by click', () => {
    const { onChoose } = renderMenu()
    const options = screen.getAllByRole('option')
    expect(options.map((option) => option.textContent)).toEqual(['Alpha', 'Bravo', 'Charlie'])
    expect(options[0]).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Menu drawn by Overdeck for the page')).toBeTruthy()
    expect(screen.getByRole('listbox').parentElement).toHaveStyle({ left: '10px', top: '25px' })
    fireEvent.click(options[2]!)
    expect(onChoose).toHaveBeenCalledWith(2)
  })

  it('ignores a disabled option', () => {
    const { onChoose } = renderMenu()
    fireEvent.click(screen.getAllByRole('option')[1]!)
    expect(onChoose).not.toHaveBeenCalled()
  })

  it('moves with the arrow keys past disabled options and chooses with Enter', () => {
    const { onChoose } = renderMenu()
    const list = screen.getByRole('listbox')
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: 'Enter' })
    expect(onChoose).toHaveBeenCalledWith(2)
  })

  it('closes on Escape without choosing', () => {
    const { onChoose, onClose } = renderMenu()
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
    expect(onChoose).not.toHaveBeenCalled()
  })
})
