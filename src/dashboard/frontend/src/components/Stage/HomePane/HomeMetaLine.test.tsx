import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { act, cleanup, fireEvent, render as rtlRender, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { redMainEntryId, type FeedEntryRow, type ProjectCiSnapshot, type RedMainEntryName } from '@overdeck/contracts'
import { formatStamp } from '../../../lib/restartRecoveryCopy'
import { useDashboardStore } from '../../../lib/store'
import { HomeMetaLine, releaseWord } from './HomeMetaLine'
import styles from './home.module.css'

vi.mock('../../CommandDeck/ProjectDeployChip', () => ({
  ProjectDeployChip: () => <span data-testid="deploy-chip" />,
}))

const PROJECT_KEY = 'overdeck'
type Suite = ProjectCiSnapshot['suites'][string]

function ciRecord(suites: Record<string, Suite>): ProjectCiSnapshot {
  return {
    projectKey: PROJECT_KEY,
    repo: 'eltmon/overdeck',
    branch: 'main',
    headSha: '0123456789abcdef',
    suites,
    updatedAt: '2026-11-15T08:10:00.000Z',
  }
}

function releaseFixture(overrides: Record<string, unknown> = {}) {
  return {
    projectKey: PROJECT_KEY,
    available: true,
    repo: 'eltmon/overdeck',
    releaseWorkflow: 'release.yml',
    runs: [{
      id: 1,
      displayTitle: 'Release v1.2.0',
      tag: 'v1.2.0',
      status: 'completed',
      conclusion: 'success',
      htmlUrl: 'https://github.com/eltmon/overdeck/actions/runs/1',
      createdAt: '2026-11-15T09:00:00.000Z',
      updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    }],
    latestRunJobs: [],
    npmPackages: [],
    githubRelease: null,
    ...overrides,
  }
}

let release: Record<string, unknown> | null = null
let identity: Record<string, unknown> | null = null

function render(ui: Parameters<typeof rtlRender>[0]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return rtlRender(ui, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> })
}

beforeEach(() => {
  release = null
  identity = null
  useDashboardStore.setState({ ciByProjectKey: {}, activityFeedByKey: {} })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/projects/overdeck/release-status' && release) return Response.json(release)
    if (url === '/api/github/identities' && identity) {
      return Response.json({ ghLogin: null, appSlug: null, owners: [{ owner: 'eltmon', projects: [{ key: PROJECT_KEY, name: 'Overdeck', repo: 'eltmon/overdeck', ...identity }] }] })
    }
    return new Response('not found', { status: 404 })
  }))
  vi.spyOn(window, 'open').mockImplementation(() => null)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// These class checks do not prove a colour: Vitest applies no module CSS. The Playwright spec does.
describe('HomeMetaLine (PAN-6898)', () => {
  it('renders the path with the home directory as ~ and the branch', () => {
    render(<HomeMetaLine projectKey={PROJECT_KEY} path="/home/someone/Projects/overdeck" branch="main" />)

    const line = screen.getByTestId('home-meta-line')
    expect(line).toHaveTextContent('~/Projects/overdeck')
    expect(line).toHaveTextContent('main')
    expect(within(line).getByTestId('deploy-chip')).toBeInTheDocument()
    expect(line.querySelector('[data-meta="identity"]')).toBeNull()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('says No CI yet without a CI record', () => {
    render(<HomeMetaLine projectKey={PROJECT_KEY} branch="main" />)
    expect(screen.getByText('No CI yet')).toHaveAttribute('title', 'No CI results have been recorded for this project')
    expect(screen.queryByRole('link', { name: /CI/ })).not.toBeInTheDocument()
  })

  it.each([['success', 'CI was passing 9 hours ago'], ['failure', 'CI was failing 9 hours ago']])('says how old a last known %s is, without a colour, and that it is from before the restart (PAN-7662, PAN-7623)', (conclusion, text) => {
    const suites = { '1': { status: 'completed', conclusion, htmlUrl: 'https://x/1' } }
    const last = { ...ciRecord(suites), updatedAt: new Date(Date.now() - 9 * 3_600_000).toISOString(), lastKnown: true }
    useDashboardStore.setState({ ciByProjectKey: { [PROJECT_KEY]: last } })
    render(<HomeMetaLine projectKey={PROJECT_KEY} branch="main" />)
    const link = screen.getByRole('link', { name: text })
    expect(link).toHaveAttribute('title', `main @ ${last.headSha.slice(0, 7)} — ${conclusion} (1/1 workflows), as of ${formatStamp(last.updatedAt)}, from before the restart`)
    expect(link).not.toHaveClass(styles.toneBad!)
    expect(link.querySelector('.bg-state-waiting')).not.toBeNull()
    act(() => useDashboardStore.setState({ ciByProjectKey: { [PROJECT_KEY]: ciRecord(suites) } }))
    expect(screen.getByRole('link', { name: conclusion === 'failure' ? 'CI failing' : 'CI passing' })).toBeInTheDocument()
  })

  it('says CI passing, CI failing or CI running k/n from the project CI record', () => {
    useDashboardStore.setState({
      ciByProjectKey: { [PROJECT_KEY]: ciRecord({ '1': { status: 'completed', conclusion: 'success', htmlUrl: 'https://x/1' } }) },
    })
    const { rerender } = render(<HomeMetaLine projectKey={PROJECT_KEY} branch="main" />)
    const passing = screen.getByRole('link', { name: 'CI passing' })
    expect(passing).not.toHaveClass(styles.toneBad!)
    expect(passing).not.toHaveClass(styles.toneLive!)
    fireEvent.click(passing)
    expect(window.open).toHaveBeenCalledWith('https://x/1', '_blank', 'noopener,noreferrer')

    useDashboardStore.setState({
      ciByProjectKey: { [PROJECT_KEY]: ciRecord({ '1': { status: 'completed', conclusion: 'failure', htmlUrl: 'https://x/1' } }) },
    })
    rerender(<HomeMetaLine projectKey={PROJECT_KEY} branch="main" />)
    expect(screen.getByRole('link', { name: 'CI failing' })).toHaveClass(styles.toneBad!)

    useDashboardStore.setState({
      ciByProjectKey: {
        [PROJECT_KEY]: ciRecord({
          '1': { status: 'completed', conclusion: 'success', htmlUrl: 'https://x/1' },
          '2': { status: 'in_progress', conclusion: null, htmlUrl: 'https://x/2' },
          '3': { status: 'queued', conclusion: null, htmlUrl: 'https://x/3' },
        }),
      },
    })
    rerender(<HomeMetaLine projectKey={PROJECT_KEY} branch="main" />)
    expect(screen.getByRole('link', { name: 'CI running 1/3' })).toHaveClass(styles.toneLive!)
  })

  it('says since when a branch is red that nobody works on, without the alarm colour (PAN-7331)', async () => {
    const failing = ciRecord({ '1': { status: 'completed', conclusion: 'failure', htmlUrl: 'https://x/1' } })
    useDashboardStore.setState({ ciByProjectKey: { [PROJECT_KEY]: failing } })
    release = { available: false, runs: [], quietRedMain: { sha: '7408b511f000', url: 'https://x/run', since: '2026-12-06T12:00:00Z' } }
    render(<HomeMetaLine projectKey={PROJECT_KEY} branch="main" />)
    const word = await screen.findByRole('link', { name: `main red since ${new Date('2026-12-06T12:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} (7408b51)` })
    expect(word).not.toHaveClass(styles.toneBad!)
    expect(word).toHaveAttribute('title', expect.stringContaining('main @ 7408b51 failed. Nobody pushed'))
    fireEvent.click(word)
    expect(window.open).toHaveBeenCalledWith('https://x/run', '_blank', 'noopener,noreferrer')

    act(() => useDashboardStore.setState({ ciByProjectKey: { [PROJECT_KEY]: ciRecord({ '1': { status: 'completed', conclusion: 'success', htmlUrl: 'https://x/1' } }) } }))
    expect(screen.getByRole('link', { name: 'CI passing' })).toBeInTheDocument()
  })

  describe('what is done about a red main (PAN-7478)', () => {
    const runUrl = 'https://github.com/eltmon/overdeck/actions/runs/77'
    const redRow = (name: RedMainEntryName, repo = 'eltmon/overdeck'): FeedEntryRow => ({
      kind: 'entry', key: `entry:${redMainEntryId(repo, 77, name)}`, family: 'other', source: 'cloister', level: 'info', message: 'overdeck: main is red',
      details: null, at: '2026-12-24T06:00:00.000Z', since: '2026-12-24T06:00:00.000Z', needsYou: false, link: runUrl,
    })
    const show = (...rows: FeedEntryRow[]) => useDashboardStore.setState({ activityFeedByKey: Object.fromEntries(rows.map((row) => [row.key, row])) })
    const repo = { label: 'eltmon/overdeck', href: 'https://github.com/eltmon/overdeck' }

    it.each([
      ['first', 'main red, being checked again', styles.toneLive!],
      ['repair', 'main red, being repaired', styles.toneLive!],
      ['again', 'main red, nobody repairs it', styles.toneBad!],
      ['unfinished', 'main red, nobody repairs it', styles.toneBad!],
    ] as const)('the entry "%s" says "%s" and opens the run', (name, text, tone) => {
      // The failed jobs run again, so the CI record itself says only that something runs.
      useDashboardStore.setState({ ciByProjectKey: { [PROJECT_KEY]: ciRecord({ '1': { status: 'in_progress', conclusion: null, htmlUrl: 'https://x/1' } }) } })
      show(redRow(name, 'Eltmon/Overdeck'))
      render(<HomeMetaLine projectKey={PROJECT_KEY} repo={repo} branch="feature/x" />)
      const word = screen.getByRole('link', { name: text })
      expect(word).toHaveClass(tone)
      fireEvent.click(word)
      expect(window.open).toHaveBeenCalledWith(runUrl, '_blank', 'noopener,noreferrer')
      act(() => show())
      expect(screen.getByRole('link', { name: 'CI running 0/1' })).toBeInTheDocument()
    })

    it('shows also before a CI result is known, and never for another repository', () => {
      show(redRow('again', 'eltmon/other'))
      render(<HomeMetaLine projectKey={PROJECT_KEY} repo={repo} branch="feature/x" />)
      expect(screen.getByText('No CI yet')).toBeInTheDocument()
      act(() => show(redRow('repair')))
      expect(screen.getByRole('link', { name: 'main red, being repaired' })).toBeInTheDocument()
    })

    it('gives way to the word of a project where nobody works', async () => {
      useDashboardStore.setState({ ciByProjectKey: { [PROJECT_KEY]: ciRecord({ '1': { status: 'completed', conclusion: 'failure', htmlUrl: 'https://x/1' } }) } })
      release = { available: false, runs: [], quietRedMain: { sha: '7408b511f000', url: 'https://x/run', since: null } }
      show(redRow('again'))
      render(<HomeMetaLine projectKey={PROJECT_KEY} repo={repo} branch="main" />)
      expect(await screen.findByRole('link', { name: 'main red (7408b51)' })).toBeInTheDocument()
    })
  })

  it.each([
    ['of others', true, [], { tone: false, text: 'CI failing' }],
    ['of others with a star', true, [PROJECT_KEY], { tone: true, text: 'CI failing' }],
    ['own', false, [], { tone: true, text: 'main red, nobody repairs it' }],
  ])('says a failed CI of a project %s by whether the user can repair it (PAN-8099)', async (_name, ofOthers, stars, expected) => {
    useDashboardStore.setState({
      ciByProjectKey: { [PROJECT_KEY]: ciRecord({ 1: { status: 'completed', conclusion: 'failure', htmlUrl: 'https://x/run' } as Suite }) },
    })
    // What the patrol wrote before it left repositories of others alone.
    const key = `entry:${redMainEntryId('eltmon/overdeck', 77, 'again')}`
    useDashboardStore.setState({ activityFeedByKey: { [key]: {
      kind: 'entry', key, family: 'other', source: 'cloister', level: 'info', message: 'overdeck: main is red',
      details: null, at: '2026-12-24T06:00:00.000Z', since: '2026-12-24T06:00:00.000Z', needsYou: false, link: 'https://x/red',
    } satisfies FeedEntryRow } })
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/registered-projects/personal') return Response.json({ stars, lastUsed: {}, open: [] })
      if (url.startsWith('/api/registered-projects/news')) return Response.json({ asOf: 1, projects: [{ key: PROJECT_KEY, ...(ofOthers ? { ofOthers } : {}) }] })
      return new Response('not found', { status: 404 })
    }))
    render(<HomeMetaLine projectKey={PROJECT_KEY} branch="main" />)
    await waitFor(() => {
      const chip = screen.getByRole('link')
      expect(chip).toHaveTextContent(expected.text)
      expect(chip.classList.contains(styles.toneBad!)).toBe(expected.tone)
    })
  })

  it('names the latest successful release and opens the release panel in a popover', async () => {
    release = releaseFixture()
    render(<HomeMetaLine projectKey={PROJECT_KEY} branch="main" />)

    const segment = await screen.findByRole('button', { name: 'v1.2.0, 2h ago' })
    expect(screen.queryByTestId('project-release-panel')).not.toBeInTheDocument()
    expect(segment).toHaveAttribute('title', 'v1.2.0 released 2h ago')
    fireEvent.click(segment)
    const popover = screen.getByRole('dialog', { name: 'Release details' })
    expect(popover.parentElement).toBe(document.body)
    expect(await within(popover).findByTestId('project-release-panel')).toBeInTheDocument()
  })

  it('says release failed for a completed run that did not succeed', async () => {
    release = releaseFixture({
      runs: [{ ...releaseFixture().runs[0], conclusion: 'failure' }],
    })
    render(<HomeMetaLine projectKey={PROJECT_KEY} branch="main" />)

    expect(await screen.findByRole('button', { name: 'v1.2.0 release failed' })).toHaveClass(styles.toneBad!)
  })

  it('reads a release status without a run list as no runs instead of crashing', () => {
    expect(releaseWord({ available: true } as Parameters<typeof releaseWord>[0])).toEqual({ text: 'No release runs yet' })
    expect(releaseWord({} as Parameters<typeof releaseWord>[0])).toEqual({ text: 'No releases' })
  })

  it('says releasing in the live tone while a release runs', () => {
    expect(releaseWord({ available: true, runs: [{ tag: 'v1.3.0', status: 'in_progress', conclusion: null, updatedAt: '' }] }))
      .toEqual({ text: 'releasing v1.3.0…', tone: 'live' })
  })

  it('links the repository in a new tab', () => {
    render(<HomeMetaLine projectKey={PROJECT_KEY} repo={{ label: 'eltmon/overdeck', href: 'https://github.com/eltmon/overdeck' }} branch="main" />)
    const link = screen.getByRole('link', { name: 'eltmon/overdeck' })
    expect(link).toHaveAttribute('href', 'https://github.com/eltmon/overdeck')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('names who acts on the repository, with the owner in the tooltip', async () => {
    identity = { mode: 'app', actor: 'overdeck-agent[bot]', detail: 'Through the GitHub App.' }
    render(<HomeMetaLine projectKey={PROJECT_KEY} branch="main" />)
    const actor = await screen.findByText('overdeck-agent[bot]')
    expect(actor).toHaveAttribute('title', 'Owner eltmon. Overdeck acts on this repository as overdeck-agent[bot]. Through the GitHub App.')
    expect(actor).not.toHaveClass(styles.toneBad!)
  })

  it('says not signed in, in the bad tone, when nobody acts on the repository', async () => {
    identity = { mode: 'none', actor: null, detail: 'Run gh auth login.' }
    render(<HomeMetaLine projectKey={PROJECT_KEY} branch="main" />)
    const actor = await screen.findByText('not signed in')
    expect(actor).toHaveAttribute('title', 'Owner eltmon. Run gh auth login.')
    expect(actor).toHaveClass(styles.toneBad!)
  })

  it('says No releases for a project with no publish pipeline', async () => {
    release = releaseFixture({ available: false, runs: [] })
    render(<HomeMetaLine projectKey={PROJECT_KEY} branch="main" />)

    expect(await screen.findByText('No releases')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'No releases' })).not.toBeInTheDocument()
  })
})
