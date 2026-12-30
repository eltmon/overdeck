/** PAN-7685 WI-3: the line on the project page: its links, its lists and the look it reports. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { NewsPull, ProjectNews } from '@overdeck/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forgetInput } from '../../../lib/openProjects'
import { useDashboardStore } from '../../../lib/store'
import { setTabHidden } from '../../../test-utils/tabVisibility'
import { ProjectNewsLine } from './ProjectNewsLine'

const HOUR = 60 * 60_000
const NOW = new Date(2026, 11, 28, 12).getTime()
const pull = (number: number, over: Partial<NewsPull> = {}): NewsPull => ({
  repository: 'o/r', number, title: `Change ${number}`, url: `https://github.com/o/r/pull/${number}`, at: NOW - number, ...over,
})
const news = (over: Partial<ProjectNews> = {}): ProjectNews => ({
  key: 'od', repositories: ['o/r'], quietMain: false, since: { lookedAtMs: NOW - 3 * HOUR, seenToMs: NOW - 3 * HOUR }, seenToMs: NOW - 9,
  merges: { count: 3, atLeast: false, knownFromMs: null, href: 'https://github.com/search?merged' }, reviews: { count: 0, href: null },
  unread: [], pulls: { merges: [pull(1), pull(2), pull(3)], reviews: [] }, ...over,
})

let client: QueryClient
let answer: () => Response
let looks: unknown[]

const settle = () => act(() => vi.advanceTimersByTimeAsync(0))
async function show(over?: Partial<ProjectNews>) {
  if (over) answer = () => Response.json({ asOf: NOW, projects: [news(over)] })
  const view = render(<QueryClientProvider client={client}><ProjectNewsLine projectKey="od" /></QueryClientProvider>)
  await settle()
  return view
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
  forgetInput()
  client = new QueryClient()
  answer = () => Response.json({ asOf: NOW, projects: [news()] })
  looks = []
  vi.stubGlobal('IntersectionObserver', undefined)
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return answer()
    looks.push(JSON.parse(String(init.body)))
    return Response.json({ ok: true })
  }))
})
afterEach(() => {
  setTabHidden(false)
  cleanup()
  client.clear()
  useDashboardStore.setState({ ciByProjectKey: {} })
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('ProjectNewsLine', () => {
  it('opens a list with a link to each merge and closes it again', async () => {
    await show()
    const button = screen.getByRole('button', { name: '3 merges since you were here 3h ago' })
    expect(button.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    const links = within(screen.getByRole('list')).getAllByRole('link')
    expect(links.map((link) => [link.textContent, link.getAttribute('href'), link.getAttribute('target')])).toEqual([
      ['#1 Change 1', 'https://github.com/o/r/pull/1', '_blank'], ['#2 Change 2', 'https://github.com/o/r/pull/2', '_blank'], ['#3 Change 3', 'https://github.com/o/r/pull/3', '_blank'],
    ])
    fireEvent.click(button)
    expect(screen.queryByRole('list')).toBeNull()
  })

  it('links the rest on GitHub, and names the repository when the project has several', async () => {
    await show({
      repositories: ['o/r', 'o/s'], merges: null, since: null, reviews: { count: 25, href: 'https://github.com/search?open' },
      pulls: { merges: [], reviews: [pull(4, { repository: 'o/s', title: null })] },
    })
    fireEvent.click(screen.getByRole('button', { name: '25 pull requests to review' }))
    expect(within(screen.getByRole('list')).getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['o/s#4', 'https://github.com/o/r/pull/4'], ['All on GitHub', 'https://github.com/search?open'],
    ])
  })

  it('links one pull request directly, and the failing run in the colour of a failure', async () => {
    useDashboardStore.setState({
      ciByProjectKey: { od: { projectKey: 'od', repo: 'o/r', branch: 'main', headSha: 'abcdef1', updatedAt: '', suites: { 1: { status: 'completed', conclusion: 'failure', htmlUrl: 'https://x/run' } } } as never },
    })
    await show({ merges: { count: 1, atLeast: false, knownFromMs: null, href: 'https://github.com/o/r/pull/1' }, pulls: { merges: [pull(1)], reviews: [] } })
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByRole('link', { name: '1 merge since you were here 3h ago' }).getAttribute('href')).toBe('https://github.com/o/r/pull/1')
    const main = screen.getByRole('link', { name: 'main is failing' })
    expect(main.getAttribute('href')).toBe('https://x/run')
    expect(main.className).toContain('text-state-stuck')
  })

  it('says of a project of others whose it is, and its failing run without the colour of a failure; with a star as today (PAN-8099)', async () => {
    useDashboardStore.setState({
      ciByProjectKey: { od: { projectKey: 'od', repo: 'them/app', branch: 'main', headSha: 'abcdef1', updatedAt: '', suites: { 1: { status: 'completed', conclusion: 'failure', htmlUrl: 'https://x/run' } } } as never },
    })
    let stars: string[] = []
    const theirs = news({ repositories: ['them/app'], ofOthers: true })
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(url === '/api/registered-projects/personal' ? { stars, lastUsed: {}, open: [] } : { asOf: NOW, projects: [theirs] })))
    await show()
    const owner = screen.getByRole('link', { name: 'Repository of them' })
    expect(owner.getAttribute('href')).toBe('https://github.com/them/app')
    expect(screen.getByTestId('project-news').textContent).toMatch(/^Repository of them·3 merges/)
    const main = screen.getByRole('link', { name: 'main is failing' })
    expect(main.className).toContain('text-muted-foreground')
    expect(main.className).not.toContain('text-state-stuck')

    stars = ['od']
    await act(() => client.refetchQueries({ queryKey: ['project-personal'] }))
    await settle()
    expect(screen.queryByRole('link', { name: 'Repository of them' })).toBeNull()
    expect(screen.getByRole('link', { name: 'main is failing' }).className).toContain('text-state-stuck')
  })

  it('shows the first visit without a count, and reports the look at it', async () => {
    await show({ since: null, merges: null, pulls: { merges: [], reviews: [] } })
    expect(screen.getByTestId('project-news').textContent).toBe('Your first visit. Next time this line says what merged since.')
    expect(looks).toEqual([])
    fireEvent.pointerDown(document.body)
    await settle()
    expect(looks).toEqual([{ key: 'od', seenToMs: NOW - 9 }])
  })

  it('reports no look from a hidden tab', async () => {
    setTabHidden(true)
    await show()
    fireEvent.pointerDown(document.body)
    await settle()
    expect(looks).toEqual([])
  })

  it('renders nothing before the first answer and after a failed first read, and keeps its news over a later failure', async () => {
    answer = () => new Response('{}', { status: 404 })
    const { container, unmount } = await show()
    expect(container.textContent).toBe('')
    fireEvent.pointerDown(document.body)
    await settle()
    expect(looks).toEqual([])
    unmount()
    client.clear()
    await show({})
    answer = () => new Response('{}', { status: 500 })
    await act(() => client.refetchQueries({ queryKey: ['project-news', 'od'] }))
    expect(screen.getByRole('button', { name: '3 merges since you were here 3h ago' })).toBeTruthy()
  })
})
