import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { TerminalPane } from './TerminalPane'
import type { ReactNode } from 'react'
import type { StageContext } from '../types'
import type { WorkspacePane } from '../../../lib/panesStore'

// Mock XTerminal so the test is deterministic and free of WebSocket/PTY setup.
vi.mock('../../XTerminal', () => ({
  XTerminal: ({ sessionName, wayOut }: { sessionName: string; wayOut?: ReactNode }) => (
    <div data-testid="xterminal" data-session={sessionName}>{wayOut}</div>
  ),
}))

const ctx: StageContext = { workspaceId: 'PAN-1549', openPane: () => {} }
const pane = (over: Partial<WorkspacePane>): WorkspacePane => ({
  paneId: 'p',
  paneType: 'terminal',
  label: 'Terminal',
  createdAt: 1,
  ...over,
})

describe('TerminalPane', () => {
  it('mounts XTerminal bound to the pane terminalId', () => {
    render(<TerminalPane pane={pane({ terminalId: 'agent-pan-1549' })} ctx={ctx} />)
    const term = screen.getByTestId('xterminal')
    expect(term).toHaveAttribute('data-session', 'agent-pan-1549')
  })

  it('renders an empty state when no session is set', () => {
    render(<TerminalPane pane={pane({ terminalId: null })} ctx={ctx} />)
    expect(screen.queryByTestId('xterminal')).toBeNull()
    expect(screen.getByText(/no terminal session/i)).toBeTruthy()
  })

  it.each([
    ['agent-pan-7431-review', 'PAN-7431'],
    ['planning-pan-7431', 'PAN-7431'],
    ['strike-min-12', 'MIN-12'],
    ['agent-odd', undefined],
  ])('PAN-7454: opens the conversation of %s, not its last view', (name, issueId) => {
    localStorage.setItem(`mc-session-panel-view:${name}`, 'terminal')
    const openPane = vi.fn()
    render(<TerminalPane pane={pane({ terminalId: name })} ctx={{ ...ctx, openPane }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Open conversation' }))
    expect(openPane).toHaveBeenCalledWith({ paneType: 'agent', label: 'Agent', agentId: name, ...(issueId ? { issueId } : {}) })
    expect(localStorage.getItem(`mc-session-panel-view:${name}`)).toBe('conversation')
  })

  it.each(['term_66390d8e1e6bbb2', 'companion-1', 'default'])('PAN-7454: offers no conversation for %s', (name) => {
    render(<TerminalPane pane={pane({ terminalId: name })} ctx={ctx} />)
    expect(screen.queryByRole('button', { name: 'Open conversation' })).toBeNull()
  })

  it('unmounts without throwing (tmux session survives — no kill on unmount)', () => {
    const { unmount } = render(
      <TerminalPane pane={pane({ terminalId: 'agent-pan-1549' })} ctx={ctx} />,
    )
    expect(() => unmount()).not.toThrow()
  })
})
