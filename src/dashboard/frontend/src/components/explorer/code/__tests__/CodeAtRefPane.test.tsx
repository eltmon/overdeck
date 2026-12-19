import { render, screen } from '@testing-library/react'
import { PanRpcError, type ExplorerReadFileResult } from '@overdeck/contracts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspacePane } from '../../../../lib/panesStore'

const mocks = vi.hoisted(() => ({ readFile: vi.fn() }))

// PAN-5290: the header's root label reads the shared registry queries; no QueryClient in this test.
vi.mock('../../rootForConversation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../rootForConversation')>()),
  useRootLabel: (rootId: string | null) => rootId,
}))

vi.mock('../../explorer-rpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../explorer-rpc')>()),
  readFile: mocks.readFile,
}))

vi.mock('../MonacoCodeEditor', async () => {
  const React = await import('react')
  return {
    MonacoCodeEditor: (props: { value: string; readOnly: boolean; modelRef?: string }) => (
      <textarea data-testid="monaco" data-readonly={props.readOnly} data-model-ref={props.modelRef} value={props.value} readOnly />
    ),
  }
})

const { CodeAtRefPane } = await import('../CodeAtRefPane')
const { CodePane } = await import('../CodePane')
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
const { installStrictFetchMock } = await import('../../../../test-utils/strictFetchMock')

const SHA = '0123456789abcdef0123456789abcdef01234567'

function pane(over: Partial<WorkspacePane> = {}): WorkspacePane {
  return {
    paneId: 'p1',
    paneType: 'code',
    label: 'a.ts',
    createdAt: 0,
    explorerRootId: 'issue:PAN-1',
    explorerPath: 'src/a.ts',
    explorerRef: SHA,
    ...over,
  } as WorkspacePane
}

const ctx = { workspaceId: 'PAN-1', openPane: () => {} }

function textRead(over: Partial<ExplorerReadFileResult> = {}): ExplorerReadFileResult {
  return { kind: 'text', text: 'const a = 1\n', size: 12, mtimeMs: 0, signature: 'sig-a', lang: 'ts', writable: false, ...over }
}

beforeEach(() => {
  mocks.readFile.mockReset()
})

describe('CodeAtRefPane', () => {
  it('reads the file at the commit, once, and never without a ref', async () => {
    mocks.readFile.mockResolvedValue(textRead())
    render(<CodeAtRefPane rootId="issue:PAN-1" path="src/a.ts" commit={SHA} pane={pane()} workspaceId="PAN-1" />)
    expect(await screen.findByTestId('code-at-ref-pane')).toBeTruthy()
    expect(mocks.readFile).toHaveBeenCalledTimes(1)
    expect(mocks.readFile).toHaveBeenCalledWith('issue:PAN-1', 'src/a.ts', SHA)
    expect(mocks.readFile).not.toHaveBeenCalledWith('issue:PAN-1', 'src/a.ts')
    expect(screen.getByTestId('code-pane-at-commit').textContent).toBe(`At ${SHA.slice(0, 7)} · read-only`)
    expect(screen.queryByRole('tab', { name: 'Changes' })).toBeNull()
    expect(screen.queryByTestId('editor-bar')).toBeNull()
  })

  it('CodePane dispatches to CodeAtRefPane when the pane carries explorerRef', async () => {
    mocks.readFile.mockResolvedValue(textRead())
    render(<CodePane pane={pane()} ctx={ctx} />)
    expect(await screen.findByTestId('code-at-ref-pane')).toBeTruthy()
  })

  it('passes readOnly and modelRef through to the Monaco stub', async () => {
    mocks.readFile.mockResolvedValue(textRead())
    render(<CodeAtRefPane rootId="issue:PAN-1" path="src/a.ts" commit={SHA} pane={pane()} workspaceId="PAN-1" />)
    const editor = await screen.findByTestId('monaco')
    expect(editor.getAttribute('data-readonly')).toBe('true')
    expect(editor.getAttribute('data-model-ref')).toBe(SHA)
  })

  it('renders REF_NOT_FOUND as "This checkout doesn\'t have commit <short>."', async () => {
    mocks.readFile.mockRejectedValue(new PanRpcError({ code: 'REF_NOT_FOUND', message: `This checkout doesn't have commit ${SHA.slice(0, 7)}` }))
    render(<CodeAtRefPane rootId="issue:PAN-1" path="src/a.ts" commit={SHA} pane={pane()} workspaceId="PAN-1" />)
    expect((await screen.findByTestId('code-pane-error')).textContent).toContain(`This checkout doesn't have commit ${SHA.slice(0, 7)}.`)
  })

  it('renders NOT_FOUND as "<path> doesn\'t exist at <short>."', async () => {
    mocks.readFile.mockRejectedValue(new PanRpcError({ code: 'NOT_FOUND', message: `"src/a.ts" doesn't exist at ${SHA.slice(0, 7)}` }))
    render(<CodeAtRefPane rootId="issue:PAN-1" path="src/a.ts" commit={SHA} pane={pane()} workspaceId="PAN-1" />)
    expect((await screen.findByTestId('code-pane-error')).textContent).toContain(`src/a.ts doesn't exist at ${SHA.slice(0, 7)}.`)
  })

  it('renders the stale tab, not "Couldn\u2019t open file", on ROOT_NOT_FOUND', async () => {
    mocks.readFile.mockRejectedValue(new PanRpcError({ code: 'ROOT_NOT_FOUND', message: 'Explorer root workspace:w1 not found' }))
    const guard = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/registered-projects') return Response.json([{ key: 'PAN-1', name: 'Overdeck', path: '/p' }])
      if (method === 'GET' && url === '/api/workspace-registry') return Response.json({ workspaces: [] })
      return undefined
    })
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <CodeAtRefPane rootId="workspace:w1" path="src/a.ts" commit={SHA} pane={pane({ explorerRootId: 'workspace:w1' })} workspaceId="PAN-1" />
      </QueryClientProvider>,
    )
    expect(await screen.findByTestId('code-pane-stale')).toBeInTheDocument()
    expect(screen.queryByTestId('code-pane-error')).toBeNull()
    unmount()
    await guard.assertNoUnexpectedRequests()
    vi.unstubAllGlobals()
  })

  it('renders code-at-ref-not-text for a binary result, not an editor', async () => {
    mocks.readFile.mockResolvedValue({ kind: 'binary', size: 2048, mtimeMs: 0, signature: '', lang: '', writable: false })
    render(<CodeAtRefPane rootId="issue:PAN-1" path="img/logo.png" commit={SHA} pane={pane({ explorerPath: 'img/logo.png' })} workspaceId="PAN-1" />)
    expect(await screen.findByTestId('code-at-ref-not-text')).toBeTruthy()
    expect(screen.queryByTestId('monaco')).toBeNull()
    expect(screen.queryByTestId('file-viewer')).toBeNull()
  })

  it('renders code-at-ref-not-text for a large-text result', async () => {
    mocks.readFile.mockResolvedValue({ kind: 'large-text', size: 999999, mtimeMs: 0, signature: '', lang: 'plaintext', writable: false })
    render(<CodeAtRefPane rootId="issue:PAN-1" path="big.txt" commit={SHA} pane={pane({ explorerPath: 'big.txt' })} workspaceId="PAN-1" />)
    expect(await screen.findByTestId('code-at-ref-not-text')).toBeTruthy()
    expect(screen.queryByTestId('monaco')).toBeNull()
  })
})
