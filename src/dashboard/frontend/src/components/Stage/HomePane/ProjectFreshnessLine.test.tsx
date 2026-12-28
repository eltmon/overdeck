import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ProjectFreshness } from '@overdeck/contracts'
import { ProjectFreshnessLine } from './ProjectFreshnessLine'
import styles from './home.module.css'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
/** The server's clock is 10 minutes behind that of the page. */
const serverNow = () => Date.now() - 10 * MINUTE

let answer: () => Response
let refreshed: () => Promise<Response>
const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => (url === '/api/registered-projects/refresh' ? refreshed() : answer()))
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
    expect(title).toContain('Details are read every 30 minutes, because you starred it. Opening the project reads them at once.')
  })

  it('wakes a sleeping project up, also one without a fact (PAN-7684)', async () => {
    serve({ sleep: { sinceMs: serverNow() - DAY, stillRuns: ['on-screen'] } })
    show()
    expect(await screen.findByText('Asleep when no page shows it')).toBeInTheDocument()
    serve({ facts: { issues: { at: serverNow(), failure: null } } })
    fetchMock.mockResolvedValueOnce(Response.json({ stars: [], lastUsed: {}, open: [], changed: ['overdeck'] }))
    fireEvent.click(screen.getByRole('button', { name: 'Wake up' }))
    await waitFor(() => expect(screen.queryByText('Asleep when no page shows it')).toBeNull())
    const [url, init] = fetchMock.mock.calls.find(([called]) => called.endsWith('/change'))!
    expect([url, JSON.parse(String(init?.body))]).toEqual(['/api/registered-projects/personal/change', { keys: ['overdeck'], change: { kind: 'wake' } }])
    expect(screen.getByText('Issues checked just now')).toBeInTheDocument()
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

describe('Refresh now', () => {
  const issues = (age: number, reason?: string) => ({ facts: { issues: { at: serverNow() - age, failure: reason ? { reason, since: null } : null } } })
  const body = (project: Partial<ProjectFreshness>, done: boolean) => Response.json({ refreshed: done, project: { key: 'overdeck', repositories: ['o/a'], gap: null, plan: null, facts: {}, ...project } })
  const press = async () => fireEvent.click(await screen.findByRole('button', { name: 'Refresh now' }))

  it('says Checking while it runs, then shows the new age', async () => {
    let finish: (response: Response) => void = () => {}
    refreshed = () => new Promise((resolve) => { finish = resolve })
    serve(issues(2 * DAY))
    show()
    await press()
    expect(await screen.findByRole('button', { name: 'Checking…' })).toBeDisabled()
    expect(fetchMock).toHaveBeenLastCalledWith('/api/registered-projects/refresh', expect.objectContaining({ method: 'POST', body: '{"key":"overdeck"}' }))
    expect(screen.getByText('Issues checked 2 days ago')).toBeInTheDocument()
    serve(issues(0))
    finish(body(issues(0), true))
    expect(await screen.findByText('Issues checked just now')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Refresh now' })).toBeEnabled()
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it.each<[string, () => Response, string]>([
    ['GitHub cannot be reached', () => body(issues(2 * DAY, 'getaddrinfo ENOTFOUND'), false), 'Could not check: getaddrinfo ENOTFOUND'],
    ['no answer came in time', () => body(issues(2 * DAY), false), 'GitHub has not answered yet.'],
    ['the tracker of a project without a repository did not answer', () => body({ ...issues(2 * DAY), repositories: [] }, false), 'The tracker has not answered yet.'],
    ['the server refuses', () => Response.json({ error: 'Only a person can do this' }, { status: 403 }), 'Could not check: Only a person can do this'],
  ])('says so when %s, and leaves the age', async (_when, response, words) => {
    refreshed = async () => response()
    serve(issues(2 * DAY))
    show()
    await press()
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(words))
    expect(screen.getByText('Issues checked 2 days ago')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Refresh now' })).toBeEnabled()
  })
})
