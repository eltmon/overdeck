import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ProjectFreshness } from '@overdeck/contracts'
import { ProjectFreshnessLine } from './ProjectFreshnessLine'
import styles from './home.module.css'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
/** The server's clock is 10 minutes behind that of the page. */
const serverNow = () => Date.now() - 10 * MINUTE

let answer: () => Response
const fetchMock = vi.fn(async (_url: string) => answer())
const serve = (project: Partial<ProjectFreshness>) => {
  answer = () => Response.json({ asOf: serverNow(), projects: [{ key: 'overdeck', repositories: ['o/a'], gap: null, plan: null, facts: {}, ...project }] })
}

function show(projectKey = 'overdeck') {
  const client = new QueryClient()
  return render(<QueryClientProvider client={client}><ProjectFreshnessLine projectKey={projectKey} /></QueryClientProvider>)
}

beforeEach(() => {
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ProjectFreshnessLine (PAN-7680)', () => {
  it('shows the age of each fact by the clock of the server, with the details in the tooltip', async () => {
    serve({
      repositories: ['o/a', 'o/b'],
      plan: { kind: 'regular', reason: 'starred', everyMs: 30 * MINUTE },
      facts: { issues: { at: serverNow() - 2 * DAY, failure: null }, main: { at: serverNow(), failure: null, branch: 'main', changedAt: serverNow() - 35 * MINUTE } },
    })
    show()
    expect((await screen.findByText('Issues checked 2 days ago')).className).not.toContain(styles.toneBad)
    expect(screen.getByText('main changed 35 minutes ago')).toBeInTheDocument()
    const { title } = screen.getByTestId('project-freshness')
    expect(title).toContain('Repositories: o/a, o/b')
    expect(title).toContain('because you starred it. Overdeck does not use this pace yet.')
  })

  it('marks what could not be checked', async () => {
    serve({ facts: { pullRequests: { at: serverNow() - 2 * DAY, failure: { reason: 'getaddrinfo ENOTFOUND', since: null } } } })
    show()
    expect((await screen.findByText('Pull requests could not be checked, last checked 2 days ago')).className).toContain(styles.toneBad)
    expect(screen.getByTestId('project-freshness').title).toContain('getaddrinfo ENOTFOUND')
  })

  it.each<[string, string, () => void]>([
    ['without a fact', 'overdeck', () => serve({})],
    ['for a project that the server does not know', 'other', () => serve({ facts: { issues: { at: serverNow(), failure: null } } })],
    ['against an older server', 'overdeck', () => { answer = () => new Response('not found', { status: 404 }) }],
  ])('shows nothing %s', async (_when, key, prepare) => {
    prepare()
    const { container } = show(key)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(container).toBeEmptyDOMElement()
  })
})
