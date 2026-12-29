import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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

describe('a repository with more than 1000 open pull requests (PAN-7902)', () => {
  const ownOnly = { pullRequests: { at: serverNow(), failure: null, ownOnly: ['o/a'] } }
  it.each([['awake', null], ['asleep', { sinceMs: serverNow() - DAY, stillRuns: [] }]])('says that only the own ones are shown, and nothing is red, while it is %s', async (_state, sleep) => {
    serve({ facts: ownOnly, sleep })
    show()
    const row = await screen.findByTestId('project-own-only')
    expect(row).toHaveTextContent('Shows your own pull requests. This repository has more than 1000 open ones.')
    const line = screen.getByTestId('project-freshness')
    expect(line.title).toContain('Your own: opened by you, on a branch here, watched, or linked.')
    expect(line.textContent).not.toContain('could not be checked')
    expect(line.innerHTML).not.toContain(styles.toneBad)
  })
})

describe('why a project could not be checked (PAN-7746)', () => {
  const failing = (problem: ProjectFreshness['problem']) => serve({
    gap: 'failed', problem,
    facts: { pullRequests: { at: serverNow() - 2 * DAY, failure: { reason: problem!.reason, since: null } } },
  })

  it.each<[string, string, string | null]>([
    ['signed-out', 'GitHub is not signed in on this computer. Run gh auth login in a terminal, then Refresh now.', null],
    ['sso', 'The organization of o/a asks for single sign-on. Run gh auth refresh -h github.com, then Refresh now.', null],
    ['no-access', 'The GitHub account of this computer may not read o/a. Give it access.', 'GitHub settings'],
    ['not-found', 'GitHub does not show o/a: it is gone, or hidden from this account. Correct its name in projects.yaml, or get access.', 'GitHub settings'],
    ['no-repository', 'No GitHub repository was found for its issues. Set github_repo or tracker for overdeck in projects.yaml.', null],
    // Of a linked computer with an older version.
    ['too-many-pull-requests', 'The last check failed: boom. Overdeck tries again by itself.', null],
    ['tracker-refused', 'o/a refused the key. Check the key.', 'Tracker settings'],
    ['other', 'The last check failed: boom. Overdeck tries again by itself.', null],
    ['a-kind-of-a-newer-server', 'The last check failed: boom. Overdeck tries again by itself.', null],
  ])('says the sentence and the step for %s', async (kind, words, control) => {
    failing({ kind: kind as never, reason: 'boom', about: 'o/a' })
    show()
    const problem = await screen.findByTestId('project-problem')
    expect(problem.querySelector('span')).toHaveTextContent(words)
    expect([...problem.querySelectorAll('button')].map((button) => button.textContent)).toEqual(control ? [control] : [])
  })

  it('says "this repository" when the fault concerns all, and keeps the period of a reason', async () => {
    failing({ kind: 'no-access', reason: 'boom' })
    show()
    expect(await screen.findByTestId('project-problem')).toHaveTextContent('The GitHub account of this computer may not read this repository.')
    cleanup()
    failing({ kind: 'other', reason: 'No answer.' })
    show()
    expect(await screen.findByTestId('project-problem')).toHaveTextContent('The last check failed: No answer. Overdeck')
  })

  it.each([
    ['no-access', 'GitHub settings', 'github-identities'],
    ['tracker-refused', 'Tracker settings', 'tracker-keys'],
  ])('opens Settings for %s', async (kind, label, section) => {
    failing({ kind: kind as never, reason: 'boom' })
    show()
    fireEvent.click(await screen.findByRole('button', { name: label }))
    expect(window.location.pathname).toBe('/settings')
    expect(sessionStorage.getItem('overdeck.settingsSection')).toBe(section)
    sessionStorage.clear()
    window.history.pushState({}, '', '/')
  })

  it('goes away with the next answer that has no problem', async () => {
    failing({ kind: 'sso', reason: 'boom' })
    const client = new QueryClient()
    render(<QueryClientProvider client={client}><ProjectFreshnessLine projectKey="overdeck" /></QueryClientProvider>)
    expect(await screen.findByTestId('project-problem')).toBeInTheDocument()
    serve({ facts: { pullRequests: { at: serverNow(), failure: null } } })
    await client.invalidateQueries()
    await waitFor(() => expect(screen.queryByTestId('project-problem')).toBeNull())
  })

  it('stands without a fact, and Refresh now says that there is still no repository', async () => {
    const problem = { kind: 'no-repository', reason: 'no GitHub repository' } as const
    serve({ repositories: [], gap: 'failed', problem })
    refreshed = async () => Response.json({ refreshed: false, project: { key: 'overdeck', repositories: [], gap: 'failed', plan: null, problem, facts: {} } })
    show()
    expect(await screen.findByTestId('project-problem')).toHaveTextContent('No GitHub repository was found for its issues.')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('There is still no GitHub repository.'))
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
  })

  it('says for 60 seconds that it checked (PAN-7902)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      refreshed = async () => body(issues(0), true)
      serve(issues(0))
      show()
      await press()
      expect(await screen.findByText('Checked just now')).toHaveAttribute('role', 'status')
      expect(screen.getByRole('status').className).not.toContain(styles.toneBad)
      await act(() => vi.advanceTimersByTimeAsync(55_000))
      expect(screen.getByRole('status')).toHaveTextContent('Checked just now')
      await act(() => vi.advanceTimersByTimeAsync(5_000))
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
    } finally {
      vi.useRealTimers()
    }
  })

  it('says which fact could not be checked when the others were, main first (PAN-7902)', async () => {
    const failed = (reason: string) => ({ at: serverNow() - DAY, failure: { reason, since: null } })
    const facts: ProjectFreshness['facts'] = { issues: failed('issue reason'), pullRequests: failed('pull request reason'), main: { at: serverNow(), failure: null, branch: 'trunk', changedAt: serverNow() } }
    serve({ facts })
    show()
    const saysAfter = async (now: ProjectFreshness['facts'], words: string) => {
      refreshed = async () => body({ facts: now }, true)
      await press()
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(words))
      expect(screen.getByRole('status').className).toContain(styles.toneBad)
    }
    await saysAfter(facts, 'Could not check the pull requests: pull request reason')
    await saysAfter({ ...facts, main: { ...failed('main reason'), branch: 'trunk', changedAt: null } }, 'Could not check trunk: main reason')
    await saysAfter({ issues: facts.issues! }, 'Could not check the issues: issue reason')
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
