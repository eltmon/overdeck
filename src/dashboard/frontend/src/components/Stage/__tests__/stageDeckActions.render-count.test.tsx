/**
 * PAN-6445 — useStageDeckActions() consumers (chat links) do not re-render when
 * only conversationBeside changes, which happens on every conversation poll
 * and pane switch.
 */
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { StageDeckProvider, useStageDeckActions, type StageDeckContextValue } from '../StageDeckContext'
import { createRenderCounter } from '../../../test-utils/renderCounter'

const actions = {
  openOrFocusEditorPane: vi.fn(),
  openOrFocusAgentPane: vi.fn(),
  revealPane: vi.fn(),
  openBeside: vi.fn(() => 'code-pane'),
  openBrowserBeside: vi.fn(() => 'browser-pane'),
  openDock: vi.fn(),
}

function ActionsConsumer() {
  return <span data-testid="deck-key">{useStageDeckActions()?.deckKey}</span>
}

describe('useStageDeckActions (PAN-6445)', () => {
  it('commits an actions consumer 0 times when only conversationBeside changes, once when the deck key changes', () => {
    const counter = createRenderCounter()
    const consumer = <counter.Probe id="actions"><ActionsConsumer /></counter.Probe>
    const v1: StageDeckContextValue = { deckKey: 'deck-1', ...actions, conversationBeside: () => null }
    const { rerender } = render(<StageDeckProvider value={v1}>{consumer}</StageDeckProvider>)
    expect(screen.getByTestId('deck-key')).toHaveTextContent('deck-1')

    const v2: StageDeckContextValue = { ...v1, conversationBeside: () => null }
    rerender(<StageDeckProvider value={v2}>{consumer}</StageDeckProvider>)
    expect(counter.count('actions')).toBe(0)

    rerender(<StageDeckProvider value={{ ...v2, deckKey: 'deck-2' }}>{consumer}</StageDeckProvider>)
    expect(counter.count('actions')).toBe(1)
    expect(screen.getByTestId('deck-key')).toHaveTextContent('deck-2')
  })

  it('provides null actions outside a Stage', () => {
    render(<StageDeckProvider value={null}><ActionsConsumer /></StageDeckProvider>)
    expect(screen.getByTestId('deck-key')).toBeEmptyDOMElement()
  })
})
