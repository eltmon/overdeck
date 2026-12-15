import { createRef } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Conversation } from '../../../CommandDeck/ConversationList'
import type { useConversationMutations } from '../../../CommandDeck/useConversationMutations'
import { DialogProvider } from '../../../DialogProvider'
import { ConversationHeaderMenu, type ConversationHeaderMenuProps } from '../ConversationHeaderMenu'

// PAN-6510 (D-11): the conversation ⋯ menu opens Work with the conversation's project and issue.

vi.mock('../OpenFolderMenuItems', () => ({ OpenFolderMenuItems: () => null }))
vi.mock('../../../CommandDeck/PullRequestMenuItems', () => ({ PullRequestMenuItems: () => null }))
vi.mock('../../sharing/ShareDialog', () => ({ ShareConversationMenuItem: () => null }))
vi.mock('../../bookmarks/BookmarksDrawer', () => ({ BookmarksMenuItem: () => null }))

function conversation(over: Partial<Conversation>): Conversation {
  return {
    id: 7,
    name: 'conv-work',
    tmuxSession: 'conv-work',
    status: 'ended',
    cwd: '/srv/repo',
    issueId: null,
    createdAt: '2026-12-05T00:00:00Z',
    endedAt: null,
    lastAttachedAt: null,
    sessionAlive: false,
    ...over,
  } as unknown as Conversation
}

function renderMenu(conv: Conversation, over: Partial<ConversationHeaderMenuProps> = {}) {
  const onClose = vi.fn()
  const props: ConversationHeaderMenuProps = {
    open: true,
    conversation: conv,
    viewMode: 'conversation',
    convMutations: { isStopPending: () => false } as unknown as ReturnType<typeof useConversationMutations>,
    archivePending: false,
    onClose,
    triggerRef: createRef<HTMLButtonElement>(),
    native: false,
    aboutOpen: false,
    onToggleAbout: () => {},
    hideToolCalls: false,
    onToggleHideToolCalls: () => {},
    subagentCount: 0,
    onToggleSubagents: () => {},
    retitlePending: false,
    onRetitle: () => {},
    ...over,
  }
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DialogProvider>
        <ConversationHeaderMenu {...props} />
      </DialogProvider>
    </QueryClientProvider>,
  )
  return { onClose }
}

beforeEach(() => {
  window.history.replaceState(null, '', '/conv/7')
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([])))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

describe('ConversationHeaderMenu Open in Work (PAN-6510)', () => {
  it('opens Work with the project and issue and closes the menu', () => {
    const onPopState = vi.fn()
    window.addEventListener('popstate', onPopState)
    const { onClose } = renderMenu(conversation({ issueId: 'PAN-7', projectKey: 'overdeck' }))

    fireEvent.click(screen.getByTestId('conversation-menu-open-in-work'))
    window.removeEventListener('popstate', onPopState)

    expect(`${window.location.pathname}${window.location.search}`).toBe('/work/board?project=overdeck&issue=PAN-7')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onPopState).toHaveBeenCalledTimes(1)
  })

  it('falls back to the registered project that holds the conversation\'s folder', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json([{ key: 'overdeck', name: 'Overdeck', path: '/srv/repo' }])))
    renderMenu(conversation({ cwd: '/srv/repo/workspaces/feature-pan-1' }))

    fireEvent.click(await screen.findByTestId('conversation-menu-open-in-work'))

    expect(`${window.location.pathname}${window.location.search}`).toBe('/work/board?project=overdeck')
  })

  it('is absent in the phone app', () => {
    renderMenu(conversation({ issueId: 'PAN-7', projectKey: 'overdeck' }), { native: true })
    expect(screen.queryByTestId('conversation-menu-open-in-work')).toBeNull()
  })

  it('is absent when the conversation has neither an issue nor a project', () => {
    renderMenu(conversation({}))
    expect(screen.queryByTestId('conversation-menu-open-in-work')).toBeNull()
  })

  it('is absent in a popout window', () => {
    window.history.replaceState(null, '', '/popout/conversation/7')
    renderMenu(conversation({ issueId: 'PAN-7', projectKey: 'overdeck' }))
    expect(screen.queryByTestId('conversation-menu-open-in-work')).toBeNull()
  })
})

describe('ConversationHeaderMenu Acceptance results (PAN-6515)', () => {
  function stubAcceptance(enabled: boolean) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/projects/overdeck/acceptance') return Response.json({ projectKey: 'overdeck', enabled, issues: {} })
      return Response.json([])
    })
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  it('opens Work on the issue\'s Acceptance tab for an opted-in project', async () => {
    stubAcceptance(true)
    const onPopState = vi.fn()
    window.addEventListener('popstate', onPopState)
    const { onClose } = renderMenu(conversation({ issueId: 'PAN-1', projectKey: 'overdeck' }))

    fireEvent.click(await screen.findByTestId('conversation-menu-acceptance'))
    window.removeEventListener('popstate', onPopState)

    expect(`${window.location.pathname}${window.location.search}`).toBe('/work/board?project=overdeck&issue=PAN-1&tab=acceptance')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onPopState).toHaveBeenCalledTimes(1)
  })

  it('is absent for a project without opt-in', async () => {
    const fetchMock = stubAcceptance(false)
    renderMenu(conversation({ issueId: 'PAN-1', projectKey: 'overdeck' }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => String(input) === '/api/projects/overdeck/acceptance')).toBe(true))
    await Promise.resolve()
    expect(screen.queryByTestId('conversation-menu-acceptance')).toBeNull()
  })

  it('is absent, and asks nothing, when the conversation has no issue', async () => {
    const fetchMock = stubAcceptance(true)
    renderMenu(conversation({ projectKey: 'overdeck' }))
    await Promise.resolve()
    expect(screen.queryByTestId('conversation-menu-acceptance')).toBeNull()
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/acceptance'))).toBe(false)
  })
})

describe('ConversationHeaderMenu Delivery metrics (PAN-6519)', () => {
  it('opens Work Analytics with the project and issue and closes the menu', () => {
    const onPopState = vi.fn()
    window.addEventListener('popstate', onPopState)
    try {
      const { onClose } = renderMenu(conversation({ issueId: 'PAN-7', projectKey: 'overdeck' }))
      fireEvent.click(screen.getByTestId('conversation-menu-delivery-metrics'))
      expect(`${window.location.pathname}${window.location.search}`).toBe('/work/analytics?project=overdeck&issue=PAN-7')
      expect(window.history.state).toEqual({ tab: 'metrics' })
      expect(onClose).toHaveBeenCalledTimes(1)
      expect(onPopState).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('popstate', onPopState)
    }
  })

  it('is absent when no project resolves', async () => {
    renderMenu(conversation({ issueId: 'PAN-7' }))
    await Promise.resolve()
    expect(screen.queryByTestId('conversation-menu-delivery-metrics')).toBeNull()
  })
})

describe('ConversationHeaderMenu Customer feedback (PAN-6522)', () => {
  function stubFeedback(projects: Array<{ projectKey: string; name: string }>) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/projects/feedback-enabled') return Response.json({ projects })
      return Response.json([])
    })
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  it('opens Work Feedback with the project and issue for an enabled project', async () => {
    stubFeedback([{ projectKey: 'overdeck', name: 'Overdeck' }])
    const onPopState = vi.fn()
    window.addEventListener('popstate', onPopState)
    const { onClose } = renderMenu(conversation({ issueId: 'PAN-5', projectKey: 'overdeck' }))

    const item = await screen.findByTestId('conversation-menu-feedback')
    expect(item.textContent).toContain('Customer feedback')
    fireEvent.click(item)
    window.removeEventListener('popstate', onPopState)

    expect(`${window.location.pathname}${window.location.search}`).toBe('/work/feedback?project=overdeck&issue=PAN-5')
    expect(window.history.state).toEqual({ tab: 'feedback' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onPopState).toHaveBeenCalledTimes(1)
  })

  it('is absent for a project without feedback', async () => {
    const fetchMock = stubFeedback([{ projectKey: 'other', name: 'Other' }])
    renderMenu(conversation({ issueId: 'PAN-5', projectKey: 'overdeck' }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => String(input) === '/api/projects/feedback-enabled')).toBe(true))
    await Promise.resolve()
    expect(screen.queryByTestId('conversation-menu-feedback')).toBeNull()
  })
})

describe('ConversationHeaderMenu Team notes (PAN-6521)', () => {
  function stubTeam(projects: string[]) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/team/me') return Response.json({ principal: { kind: 'operator', login: 'octo-host' }, projects: projects.map((projectKey) => ({ projectKey, name: projectKey, role: 'operator' })) })
      return Response.json([])
    })
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  // AC conversation-menu-link.ac1
  it('opens Work on the issue\'s Team tab for a shared project', async () => {
    stubTeam(['alpha'])
    const onPopState = vi.fn()
    window.addEventListener('popstate', onPopState)
    const { onClose } = renderMenu(conversation({ issueId: 'PAN-12', projectKey: 'alpha' }))

    fireEvent.click(await screen.findByTestId('conversation-menu-team-notes'))
    window.removeEventListener('popstate', onPopState)

    expect(`${window.location.pathname}${window.location.search}`).toBe('/work/board?project=alpha&issue=PAN-12&tab=team')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onPopState).toHaveBeenCalledTimes(1)
  })

  // AC conversation-menu-link.ac2
  it('is absent for a project that is not shared', async () => {
    const fetchMock = stubTeam(['beta'])
    renderMenu(conversation({ issueId: 'PAN-12', projectKey: 'alpha' }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => String(input) === '/api/team/me')).toBe(true))
    await Promise.resolve()
    expect(screen.queryByTestId('conversation-menu-team-notes')).toBeNull()
  })

  // AC conversation-menu-link.ac2
  it('is absent, and asks nothing, when the conversation has no issue', async () => {
    const fetchMock = stubTeam(['alpha'])
    renderMenu(conversation({ projectKey: 'alpha' }))
    await Promise.resolve()
    expect(screen.queryByTestId('conversation-menu-team-notes')).toBeNull()
    expect(fetchMock.mock.calls.some(([input]) => String(input) === '/api/team/me')).toBe(false)
  })
})
