import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { BrowserAgentBadge } from './BrowserAgentBadge'

// PAN-6042 D-17: the badge names the agent driving the tab.

describe('BrowserAgentBadge', () => {
  it('shows the agent label with a title', () => {
    render(<BrowserAgentBadge agent={{ id: 'agent-acme-42', label: 'ACME-42 · work' }} />)
    const badge = screen.getByText('ACME-42 · work')
    expect(badge.getAttribute('title')).toBe('ACME-42 · work is driving this tab')
  })

  it('renders nothing without an agent', () => {
    const { container } = render(<BrowserAgentBadge agent={null} />)
    expect(container.innerHTML).toBe('')
  })
})
