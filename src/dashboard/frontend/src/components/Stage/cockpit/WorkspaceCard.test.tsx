import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

const workspace = vi.hoisted(() => ({ data: {} as object }))
vi.mock('../../CommandDeck/ZoneCOverviewTabs/queries', () => ({
  useWorkspaceQuery: () => ({ isLoading: false, data: workspace.data }),
}))
vi.mock('../../IssueActionMenu/useIssueActions', () => ({
  useIssueActions: () => ({ all: [] }),
}))
vi.mock('../../CommandDeck/UatStackStatus', () => ({
  UatStackStatus: () => null,
  getUatStackSummary: () => null,
}))

import { WorkspaceCard } from './WorkspaceCard'

describe('WorkspaceCard attach hint', () => {
  it('points at the Terminal tab instead of guessing a tmux command', () => {
    workspace.data = { exists: true, issueId: 'PAN-1', path: '/w/feature-pan-1', agentSessionId: 'agent-pan-1' }
    render(<WorkspaceCard issueId="PAN-1" />)
    const attach = screen.getByText('agent-pan-1')
    expect(attach).toHaveAttribute('title', "Open the agent's Terminal tab to attach")
    expect(attach.getAttribute('title')).not.toContain('tmux')
  })
})

describe('WorkspaceCard without a folder (PAN-7991)', () => {
  const show = (removed?: object) => {
    workspace.data = { exists: false, issueId: 'PAN-1', ...(removed ? { removed } : {}) }
    return render(<WorkspaceCard issueId="PAN-1" />).container
  }

  it('says when Overdeck removed it, and names the branch only when it is there', () => {
    const removed = { at: '2026-12-26T12:00:00Z', branch: 'feature/pan-1' }
    expect(show({ ...removed, branchKept: true })).toHaveTextContent('Overdeck removed the work folder on Dec 26, 2026. The branch feature/pan-1 is kept. A new folder is made from it when work starts again.')
    expect(show({ ...removed, branchKept: false })).not.toHaveTextContent('The branch')
  })

  it('says "No workspace." when there is no record of a removal', () => {
    expect(show()).toHaveTextContent('No workspace.')
  })
})
