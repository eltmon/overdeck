/** PAN-6887: connecting a prefix-only project to GitHub Issues from the dialog. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { DialogProvider } from '../../DialogProvider'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectIssueTrackerView } from '@overdeck/contracts'
import { useDashboardStore } from '../../../lib/store'
import { installStrictFetchMock } from '../../../test-utils/strictFetchMock'
import { StartIssueDialog } from './StartIssueDialog'

vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json' }),
}))

const PATH = '/api/projects/dfai/issue-tracker'
const WORD_LISTS = ['/api/issues/resource-allocated?scan=1&kept=1', '/api/registered-projects', '/api/conversations']
const PROJECT = { key: 'dfai', name: 'DFAI', path: '/repo', issuePrefixes: ['DFAI'] }

let view: ProjectIssueTrackerView
let answer: () => Response
let fetchControl: ReturnType<typeof installStrictFetchMock>
let client: QueryClient

beforeEach(async () => {
  view = { status: 'suggest-github', githubRepo: 'eltmon/dfai' }
  fetchControl = installStrictFetchMock(({ method, url }) => {
    // The lists behind the word of each option (`useWordsOf`).
    if (method === 'GET' && WORD_LISTS.includes(url)) return Response.json([])
    if (url !== PATH) return undefined
    return method === 'POST' ? answer() : Response.json(view)
  })
  useDashboardStore.setState({ issuesRaw: [], agentsById: {}, derivedIssueStateByIssueId: {} })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><DialogProvider><StartIssueDialog project={PROJECT} features={[]} onClose={vi.fn()} /></DialogProvider></QueryClientProvider>)
  await screen.findByText(/No tracker is connected to DFAI\./)
})

afterEach(async () => {
  cleanup()
  await fetchControl.assertNoUnexpectedRequests()
  vi.unstubAllGlobals()
})

const requests = (method: string) => fetchControl.fetchMock.mock.calls.filter(([url, init]) => (init?.method ?? 'GET') === method && !WORD_LISTS.includes(String(url)))
const connectButton = (repo = 'eltmon/dfai') => screen.getByRole('button', { name: `Use GitHub Issues in ${repo}` })

describe('StartIssueDialog: connect GitHub Issues', () => {
  it('offers the repository, shows no create row and sends nothing by itself', () => {
    expect(connectButton()).toBeEnabled()
    expect(screen.getByRole('dialog')).toHaveTextContent('If its issues are in Linear, add them there instead of using this button.')
    expect(screen.queryByRole('option')).not.toBeInTheDocument()
    expect(requests('POST')).toEqual([])
  })

  it('connects and then shows the create row in the same dialog', async () => {
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    answer = () => Response.json({ status: 'ready', tracker: 'github', issuesUrl: 'https://github.com/eltmon/dfai/issues' })
    fireEvent.click(connectButton())

    expect(await screen.findByRole('option', { name: 'Create new issue' })).toBeInTheDocument()
    expect(screen.queryByText(/No tracker is connected/)).not.toBeInTheDocument()
    expect(requests('POST').map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ githubRepo: 'eltmon/dfai' }])
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
      ['registered-projects'], ['command-deck-projects'], ['project-pipeline-membership', 'dfai'],
    ])
  })

  it('reads the tracker again when the project changed under the dialog', async () => {
    answer = () => Response.json({ error: 'origin-changed' }, { status: 409 })
    view = { status: 'suggest-github', githubRepo: 'eltmon/dfai-next' }
    const reads = requests('GET').length
    fireEvent.click(connectButton())

    expect(await screen.findByRole('alert')).toHaveTextContent('The project changed. Check the repository and try again.')
    await waitFor(() => expect(connectButton('eltmon/dfai-next')).toBeEnabled())
    expect(requests('GET')).toHaveLength(reads + 1)
  })

  it('says so when the request fails', async () => {
    answer = () => Response.json({ error: 'insufficient_scope' }, { status: 403 })
    fireEvent.click(connectButton())
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not connect the repository. Try again.')
    expect(connectButton()).toBeEnabled()
  })
})
