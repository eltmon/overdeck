/**
 * PAN-6898: every action and fact of the approved mockup's "Where everything
 * went" table (`const INV` in docs/design/project-home/mockup.html) is reachable
 * on the rebuilt Home and does what it did. One row per entry.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ProjectCiSnapshot, ProjectDeploySnapshot } from '@overdeck/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDashboardStore } from '../../../lib/store'
import { useProjectTeamDialog } from '../../project/team/projectTeamDialog'
import { ProjectHome } from '../ProjectHome'
import type { StageApi } from '../types'
import { useStartIssueDialogStore } from './startIssueDialogStore'

const mocks = vi.hoisted(() => ({
  openMainCheckout: vi.fn(async () => {}),
  openFolderInEditor: vi.fn(),
}))

vi.mock('../../workspace/openMainWorkspace', () => ({
  useOpenMainCheckout: () => ({ open: mocks.openMainCheckout, opening: false }),
}))
vi.mock('../../../lib/selectors/agentsWorking', () => ({
  useAgentsWorking: () => ({
    count: 2,
    byRole: { planning: 0, building: 2, review: 0, test: 0, conversation: 0, other: 0 },
    rows: [],
  }),
}))
vi.mock('../../../lib/selectors/needsYou', () => ({ useNeedsYouByProject: () => ({ here: [], outside: 3 }) }))
vi.mock('../../PanOpenInPicker', () => ({
  EDITOR_LABELS: { cursor: 'Cursor' },
  useAvailableEditors: () => ({ editors: ['cursor'], defaultCwd: null, preferred: 'cursor' }),
  openFolderInEditor: mocks.openFolderInEditor,
}))
vi.mock('../../CommandDeck/ProjectSettingsDisclosure', () => ({
  ProjectSettingsSection: () => <div data-testid="project-settings-section" />,
}))
vi.mock('./KnowledgeHomeCard', () => ({ KnowledgeHomeCard: () => null }))
vi.mock('../../merge-train/train/MergeTrain', () => ({ MergeTrain: () => null }))
vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json' }),
}))

const CI_FAILING: ProjectCiSnapshot = {
  projectKey: 'overdeck',
  repo: 'eltmon/overdeck',
  branch: 'main',
  headSha: '0123456789abcdef',
  suites: { '1': { status: 'completed', conclusion: 'failure', htmlUrl: 'https://ci.test/1' } },
  updatedAt: '2026-12-19T08:10:00.000Z',
}

const DEPLOY = {
  projectKey: 'overdeck',
  phase: 'awaiting-approval',
  trigger: 'pan reload',
  startedAt: '2026-12-19T08:10:00.000Z',
} as unknown as ProjectDeploySnapshot

let renameFails: boolean
let fetchMock: ReturnType<typeof vi.fn>

interface Ctx {
  api: StageApi
  onNewConversation: ReturnType<typeof vi.fn>
  /** Queries scoped to the header band. */
  band: ReturnType<typeof within>
}

async function setup(): Promise<Ctx> {
  const api: StageApi = {
    deckKey: 'overdeck',
    openPane: vi.fn(),
    openTypedPane: vi.fn(),
    openIssue: vi.fn(),
    openOrFocusAgentPane: vi.fn(),
    toggleTerminal: vi.fn(),
    openTerminalDrawer: vi.fn(),
    openDock: vi.fn(),
  }
  const onNewConversation = vi.fn().mockResolvedValue({ error: 'The harness is not installed' })
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ProjectHome projectName="Overdeck" projectKey="overdeck" onNewConversation={onNewConversation} api={api} />
    </QueryClientProvider>,
  )
  const band = within(screen.getByRole('banner', { name: 'Project header' }))
  // The registered project, its release, its identity and its commits have all loaded.
  await band.findByRole('link', { name: 'eltmon/overdeck' })
  await band.findByRole('button', { name: /^v1\.2\.0, / })
  await band.findByText('overdeck-agent[bot]')
  await band.findByRole('button', { name: /^Landed this week: 1 landed/ })
  return { api, onNewConversation, band }
}

const url = () => window.location.pathname + window.location.search
const click = (ctx: Ctx, name: string | RegExp) => fireEvent.click(ctx.band.getByRole('button', { name }))

const INVENTORY: ReadonlyArray<[key: string, check: (ctx: Ctx) => void | Promise<void>]> = [
  ['rename', async (ctx) => {
    click(ctx, 'Rename Overdeck')
    const input = ctx.band.getByRole('textbox', { name: 'Rename Overdeck' })
    fireEvent.change(input, { target: { value: 'Overdeck App' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/projects/overdeck/rename',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ name: 'Overdeck App' }) }),
    ))
  }],
  ['rename-error', async (ctx) => {
    renameFails = true
    click(ctx, 'Rename Overdeck')
    const input = ctx.band.getByRole('textbox', { name: 'Rename Overdeck' })
    fireEvent.change(input, { target: { value: 'Krux' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await ctx.band.findByRole('alert')).toHaveTextContent("Project name 'Krux' is taken")
  }],
  ['repo', (ctx) => {
    expect(ctx.band.getByRole('link', { name: 'eltmon/overdeck' })).toHaveAttribute('href', 'https://github.com/eltmon/overdeck')
  }],
  ['settings', (ctx) => {
    click(ctx, 'Settings')
    expect(within(screen.getByRole('dialog', { name: 'Project settings' })).getByTestId('project-settings-section')).toBeInTheDocument()
  }],
  ['team', (ctx) => {
    click(ctx, 'Team')
    expect(useProjectTeamDialog.getState().target).toEqual({ projectKey: 'overdeck', projectName: 'Overdeck', issueId: null })
  }],
  ['path', (ctx) => {
    expect(ctx.band.getByText('~/overdeck')).toBeInTheDocument()
    expect(ctx.band.getByRole('heading', { name: 'Overdeck' })).toHaveAttribute('title', 'Overdeck · ~/overdeck')
  }],
  ['branch', (ctx) => {
    expect(ctx.band.getByTitle('Working branch')).toHaveTextContent('main')
  }],
  ['release', async (ctx) => {
    click(ctx, /^v1\.2\.0, /)
    const popover = within(screen.getByRole('dialog', { name: 'Release details' }))
    expect(await popover.findByTestId('project-release-panel')).toBeInTheDocument()
  }],
  ['ci', (ctx) => {
    fireEvent.click(ctx.band.getByRole('link', { name: 'CI failing' }))
    expect(window.open).toHaveBeenCalledWith('https://ci.test/1', '_blank', 'noopener,noreferrer')
  }],
  ['deploy', (ctx) => {
    act(() => useDashboardStore.setState({ deployByProjectKey: { overdeck: DEPLOY } }))
    expect(ctx.band.getByTestId('project-deploy-chip')).toHaveTextContent('Deploy: approve restart')
  }],
  ['identity', (ctx) => {
    expect(ctx.band.getByText('overdeck-agent[bot]')).toHaveAttribute('title', expect.stringContaining('Owner eltmon.'))
  }],
  ['new', async (ctx) => {
    click(ctx, 'New conversation')
    fireEvent.keyDown(ctx.band.getByRole('textbox', { name: 'Start a conversation or an issue' }), { key: 'Enter' })
    await waitFor(() => expect(ctx.onNewConversation).toHaveBeenCalledWith('overdeck', undefined))
  }],
  ['options', (ctx) => {
    click(ctx, /^New conversation options, now /)
    const menu = within(screen.getByRole('dialog', { name: 'New conversation options' }))
    expect(menu.getByRole('menuitem', { name: 'New conversation with options…' })).toBeInTheDocument()
  }],
  ['launch-error', async (ctx) => {
    click(ctx, 'New conversation')
    fireEvent.keyDown(ctx.band.getByRole('textbox', { name: 'Start a conversation or an issue' }), { key: 'Enter' })
    expect(await ctx.band.findByRole('alert')).toHaveTextContent('The harness is not installed')
  }],
  ['start', (ctx) => {
    click(ctx, 'Start an issue…')
    expect(useStartIssueDialogStore.getState()).toMatchObject({ open: true, projectKey: 'overdeck' })
  }],
  ['files', (ctx) => {
    click(ctx, 'Files')
    expect(ctx.api.openDock).toHaveBeenCalledWith({ tab: 'files' })
  }],
  ['changes', (ctx) => {
    click(ctx, 'Changes on main')
    expect(ctx.api.openDock).toHaveBeenCalledWith({ tab: 'changes' })
  }],
  ['terminal', (ctx) => {
    click(ctx, 'Terminal')
    expect(ctx.api.toggleTerminal).toHaveBeenCalledTimes(1)
  }],
  ['browser', (ctx) => {
    click(ctx, 'Browser')
    expect(ctx.api.openPane).toHaveBeenCalledWith({ paneType: 'browser', label: 'Browser', browserOwner: { kind: 'floating' } })
  }],
  ['editor', (ctx) => {
    click(ctx, 'Open in Cursor')
    expect(mocks.openFolderInEditor).toHaveBeenCalledWith('/home/someone/overdeck', 'cursor')
  }],
  ['checkout', (ctx) => {
    click(ctx, 'Main checkout')
    expect(mocks.openMainCheckout).toHaveBeenCalledWith('overdeck')
  }],
  ['workspace', (ctx) => {
    click(ctx, 'New workspace')
    expect(url()).toBe('/workspaces/new?project=overdeck')
  }],
  ['f-agents', (ctx) => {
    click(ctx, 'Agents working: 2 working. 2 building')
    expect(url()).toBe('/agents')
  }],
  ['f-needs', (ctx) => {
    click(ctx, 'Needs you: 0 need you. 3 outside this project')
    expect(url()).toBe('/activity?view=feed')
  }],
  ['f-review', (ctx) => {
    click(ctx, /^In review: 0 in review/)
    expect(url()).toBe('/work/board?project=overdeck')
  }],
  ['f-landed', (ctx) => {
    click(ctx, /^Landed this week: 1 landed/)
    expect(ctx.api.openDock).toHaveBeenCalledWith({ tab: 'changes' })
  }],
  ['f-spend', async (ctx) => {
    fireEvent.click(await ctx.band.findByRole('button', { name: 'Spend this week: $12.00 spent. this week · $3.00 today' }))
    expect(url()).toBe('/usage?metric=cost&period=7d&breakdown=project&focus=PAN')
  }],
]

beforeEach(() => {
  renameFails = false
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path === '/api/registered-projects') {
      return Response.json([{ key: 'overdeck', name: 'Overdeck', path: '/home/someone/overdeck', linearTeam: 'PAN', githubRepo: 'eltmon/overdeck' }])
    }
    if (path.endsWith('/rename')) {
      return renameFails
        ? Response.json({ error: "Project name 'Krux' is taken" }, { status: 409 })
        : Response.json({ key: 'overdeck', name: 'Overdeck App' })
    }
    if (path.endsWith('/release-status')) {
      const now = new Date().toISOString()
      return Response.json({
        projectKey: 'overdeck',
        available: true,
        repo: 'eltmon/overdeck',
        releaseWorkflow: 'release.yml',
        runs: [{ id: 1, displayTitle: 'Release v1.2.0', tag: 'v1.2.0', status: 'completed', conclusion: 'success', htmlUrl: 'https://ci.test/2', createdAt: now, updatedAt: now }],
        latestRunJobs: [],
        npmPackages: [],
        githubRelease: null,
      })
    }
    if (path.endsWith('/changes?since=7d')) {
      return Response.json({
        projectKey: 'overdeck',
        branch: 'main',
        commits: ['fix: thing (#1)', 'chore(workspace): backlog sequence'].map((subject, i) => ({
          sha: `sha${i}`, shortSha: `s${i}`, subject, authoredAt: new Date().toISOString(), by: { kind: 'unattributed' },
        })),
      })
    }
    if (path.startsWith('/api/costs/summary')) return Response.json({ week: { totalCost: 12 }, today: { totalCost: 3 } })
    if (path === '/api/github/identities') {
      return Response.json({
        ghLogin: null,
        appSlug: null,
        owners: [{
          owner: 'eltmon',
          projects: [{ key: 'overdeck', name: 'Overdeck', repo: 'eltmon/overdeck', mode: 'app', actor: 'overdeck-agent[bot]', detail: '' }],
        }],
      })
    }
    return new Response('not found', { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(window, 'open').mockImplementation(() => null)
  window.history.replaceState(null, '', '/')
  useDashboardStore.setState({ derivedIssueStateByIssueId: {}, ciByProjectKey: { overdeck: CI_FAILING }, deployByProjectKey: {} })
})

afterEach(() => {
  cleanup()
  useProjectTeamDialog.getState().hide()
  useStartIssueDialogStore.getState().close()
  useDashboardStore.setState({ ciByProjectKey: {}, deployByProjectKey: {} })
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  mocks.openMainCheckout.mockClear()
  mocks.openFolderInEditor.mockClear()
  window.history.replaceState(null, '', '/')
})

describe('Home inventory: where everything went (PAN-6898)', () => {
  it('covers the mockup table once per entry', () => {
    expect(new Set(INVENTORY.map(([key]) => key)).size).toBe(27)
  })

  it.each(INVENTORY)('%s', async (_key, check) => {
    await check(await setup())
  })
})
