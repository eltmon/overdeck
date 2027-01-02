import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { Launcher, intentLabel, DEFAULT_INTENTS } from './Launcher'
import { useLauncherFocusStore } from '../launcherFocusStore'

describe('intentLabel', () => {
  it('follows the terminal/web/agent label rules', () => {
    expect(intentLabel({ id: 't', kind: 'terminal' })).toBe('Run in terminal:')
    expect(intentLabel({ id: 'w', kind: 'web' })).toBe('Search the web:')
    expect(intentLabel({ id: 'c', kind: 'agent', agentName: 'Claude Code' })).toBe('Ask Claude Code:')
  })

  it('renders the talk row label', () => {
    expect(intentLabel({ id: 'talk', kind: 'talk' })).toBe('Talk it through first:')
  })
})

describe('Launcher', () => {
  it('hides the dropdown when the input is empty and reveals it on typing', () => {
    render(<Launcher />)
    expect(screen.queryByRole('listbox')).toBeNull()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hello' } })
    expect(screen.getByRole('listbox')).toBeTruthy()
    expect(screen.getAllByRole('option')).toHaveLength(DEFAULT_INTENTS.length)
  })

  it('auto-selects the first row', () => {
    render(<Launcher />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'x' } })
    const options = screen.getAllByRole('option')
    expect(options[0]).toHaveAttribute('aria-selected', 'true')
    expect(options[1]).toHaveAttribute('aria-selected', 'false')
  })

  it('clicking a row fires onSelect via onMouseDown without blurring the input', () => {
    const onSelect = vi.fn()
    render(<Launcher onSelect={onSelect} />)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'deploy' } })
    input.focus()

    const terminalRow = screen.getAllByRole('option')[1]
    // mousedown is where the action fires; default must be prevented to keep focus.
    const ev = fireEvent.mouseDown(terminalRow)
    expect(ev).toBe(false) // preventDefault was called
    expect(onSelect).toHaveBeenCalledWith(DEFAULT_INTENTS[1], 'deploy')
    expect(document.activeElement).toBe(input)
  })

  it('runs keyboard accelerators: ⌘↵ top, ⌃↵ terminal, ⌥↵ web, ⌘⇧↵ codex', () => {
    const onSelect = vi.fn()
    render(<Launcher onSelect={onSelect} />)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'go' } })

    fireEvent.keyDown(input, { key: 'Enter', metaKey: true })
    expect(onSelect).toHaveBeenLastCalledWith(DEFAULT_INTENTS[0], 'go') // claude-code (top)

    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    expect(onSelect.mock.lastCall?.[0].kind).toBe('terminal')

    fireEvent.keyDown(input, { key: 'Enter', altKey: true })
    expect(onSelect.mock.lastCall?.[0].kind).toBe('web')

    fireEvent.keyDown(input, { key: 'Enter', metaKey: true, shiftKey: true })
    expect(onSelect.mock.lastCall?.[0].id).toBe('codex')
  })

  it('plain Enter runs the highlighted selection and closes the menu without clearing the query', () => {
    const onSelect = vi.fn()
    render(<Launcher onSelect={onSelect} />)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'go' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledWith(DEFAULT_INTENTS[0], 'go')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(input).toHaveValue('go')

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledTimes(2)
  })

  it('suppresses Enter submissions while busy', () => {
    const onSelect = vi.fn()
    render(<Launcher onSelect={onSelect} busy />)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'go' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('suppresses row submissions while busy', () => {
    const onSelect = vi.fn()
    render(<Launcher onSelect={onSelect} busy />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'deploy' } })
    fireEvent.mouseDown(screen.getAllByRole('option')[1])
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('renders error text as an alert without clearing the query', () => {
    const { rerender } = render(<Launcher />)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'keep this query' } })

    rerender(<Launcher errorText="Unknown project: overdeck" />)

    expect(screen.getByRole('alert')).toHaveTextContent('Unknown project: overdeck')
    expect(input).toHaveValue('keep this query')
  })

  it('renders no alert when error text is absent', () => {
    render(<Launcher />)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('forwards inputTestId and inputRef to the input', () => {
    const ref = { current: null as HTMLInputElement | null }
    render(<Launcher inputRef={ref} inputTestId="home-composer-input" />)
    const input = screen.getByTestId('home-composer-input')
    expect(input).toBe(screen.getByRole('textbox', { name: 'Quick actions' }))
    expect(ref.current).toBe(input)
  })

  it('hides extras in compact mode but shows them otherwise', () => {
    const extras = <div data-testid="history">recent</div>
    const { rerender } = render(<Launcher extras={extras} />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'x' } })
    expect(screen.getByTestId('history')).toBeTruthy()

    rerender(<Launcher extras={extras} compact />)
    expect(screen.queryByTestId('history')).toBeNull()
    // Quick-action rows still render in compact mode.
    expect(screen.getAllByRole('option')).toHaveLength(DEFAULT_INTENTS.length)
  })
})

describe('Launcher focus request (PAN-4281 FR-11)', () => {
  it('focuses when a focus request matches its deck', () => {
    useLauncherFocusStore.getState().requestFocus('widget')
    render(<Launcher focusKey="widget" />)

    expect(screen.getByRole('textbox')).toHaveFocus()
    expect(useLauncherFocusStore.getState().pendingDeckKey).toBeNull()
  })

  it('ignores a request for another deck', () => {
    useLauncherFocusStore.getState().requestFocus('other')
    render(<Launcher focusKey="widget" />)

    expect(screen.getByRole('textbox')).not.toHaveFocus()
    expect(useLauncherFocusStore.getState().pendingDeckKey).toBe('other')
    useLauncherFocusStore.getState().clear()
  })
})
